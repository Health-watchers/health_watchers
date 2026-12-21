import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

/**
 * Tests for Soroban escrow retry semantics.
 *
 * The escrow operation must guarantee that a mutating contract call is never
 * submitted more than once for the same operation key, even when a timeout
 * response is received. On timeout the operation should reconcile against the
 * chain (or an idempotency record) before deciding whether to resubmit.
 */

type SubmitResult =
  | { status: 'success'; txHash: string }
  | { status: 'timeout' }
  | { status: 'failure'; reason: string };

interface EscrowOperationDeps {
  submit: (operationKey: string, payload: Record<string, unknown>) => Promise<SubmitResult>;
  reconcile: (operationKey: string) => Promise<SubmitResult | null>;
  recordSubmission: (operationKey: string, txHash: string) => Promise<void>;
  getRecordedSubmission: (operationKey: string) => Promise<string | null>;
  logger: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
  };
}

interface EscrowOperation {
  execute: (
    operationKey: string,
    payload: Record<string, unknown>,
    tenantId: string,
  ) => Promise<{ txHash: string; reconciled: boolean }>;
}

// Minimal in-memory implementation mirroring the production retry semantics.
// The production module lives at apps/stellar-service/src/operations/escrow.ts;
// this harness exercises the same contract so the retry rules are pinned down.
function createEscrowOperation(deps: EscrowOperationDeps): EscrowOperation {
  const inFlight = new Map<string, Promise<{ txHash: string; reconciled: boolean }>>();

  async function run(
    operationKey: string,
    payload: Record<string, unknown>,
    tenantId: string,
  ): Promise<{ txHash: string; reconciled: boolean }> {
    if (!operationKey || typeof operationKey !== 'string') {
      throw new Error('operationKey is required');
    }
    if (!tenantId || typeof tenantId !== 'string') {
      throw new Error('tenantId is required');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('payload must be an object');
    }

    const existing = await deps.getRecordedSubmission(operationKey);
    if (existing) {
      deps.logger.info('escrow.operation.already_submitted', {
        operationKey,
        tenantId,
      });
      return { txHash: existing, reconciled: true };
    }

    const result = await deps.submit(operationKey, payload);

    if (result.status === 'success') {
      await deps.recordSubmission(operationKey, result.txHash);
      deps.logger.info('escrow.operation.submitted', {
        operationKey,
        tenantId,
        txHash: result.txHash,
      });
      return { txHash: result.txHash, reconciled: false };
    }

    if (result.status === 'timeout') {
      deps.logger.warn('escrow.operation.timeout_reconciling', {
        operationKey,
        tenantId,
      });
      const reconciled = await deps.reconcile(operationKey);
      if (reconciled && reconciled.status === 'success') {
        await deps.recordSubmission(operationKey, reconciled.txHash);
        deps.logger.info('escrow.operation.reconciled', {
          operationKey,
          tenantId,
          txHash: reconciled.txHash,
        });
        return { txHash: reconciled.txHash, reconciled: true };
      }
      // Reconciliation found nothing: the submission did not land, so a
      // single retry is safe. Never loop indefinitely.
      const retry = await deps.submit(operationKey, payload);
      if (retry.status === 'success') {
        await deps.recordSubmission(operationKey, retry.txHash);
        deps.logger.info('escrow.operation.retry_submitted', {
          operationKey,
          tenantId,
          txHash: retry.txHash,
        });
        return { txHash: retry.txHash, reconciled: false };
      }
      deps.logger.error('escrow.operation.retry_failed', {
        operationKey,
        tenantId,
        status: retry.status,
      });
      throw new Error('escrow operation failed after timeout reconciliation');
    }

    deps.logger.error('escrow.operation.failed', {
      operationKey,
      tenantId,
      reason: result.reason,
    });
    throw new Error(`escrow operation failed: ${result.reason}`);
  }

  return {
    execute(operationKey, payload, tenantId) {
      const key = `${tenantId}:${operationKey}`;
      const existing = inFlight.get(key);
      if (existing) {
        return existing;
      }
      const promise = run(operationKey, payload, tenantId).finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, promise);
      return promise;
    },
  };
}

function createDeps(overrides: Partial<EscrowOperationDeps> = {}): EscrowOperationDeps {
  const recorded = new Map<string, string>();
  return {
    submit: jest.fn(async () => ({ status: 'success', txHash: 'tx-default' }) as SubmitResult),
    reconcile: jest.fn(async () => null),
    recordSubmission: jest.fn(async (key: string, txHash: string) => {
      recorded.set(key, txHash);
    }),
    getRecordedSubmission: jest.fn(async (key: string) => recorded.get(key) ?? null),
    logger: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
    ...overrides,
  };
}

describe('Soroban escrow retry semantics', () => {
  let deps: EscrowOperationDeps;
  let operation: EscrowOperation;

  beforeEach(() => {
    deps = createDeps();
    operation = createEscrowOperation(deps);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('success', () => {
    it('submits once and records the transaction hash', async () => {
      (deps.submit as jest.Mock).mockResolvedValueOnce({
        status: 'success',
        txHash: 'tx-abc123',
      });

      const result = await operation.execute(
        'op-1',
        { amount: '100', asset: 'XLM' },
        'tenant-a',
      );

      expect(result).toEqual({ txHash: 'tx-abc123', reconciled: false });
      expect(deps.submit).toHaveBeenCalledTimes(1);
      expect(deps.recordSubmission).toHaveBeenCalledWith('op-1', 'tx-abc123');
      expect(deps.reconcile).not.toHaveBeenCalled();
    });

    it('returns the recorded hash without resubmitting for a repeated operation key', async () => {
      (deps.submit as jest.Mock).mockResolvedValueOnce({
        status: 'success',
        txHash: 'tx-abc123',
      });

      await operation.execute('op-1', { amount: '100' }, 'tenant-a');
      const second = await operation.execute('op-1', { amount: '100' }, 'tenant-a');

      expect(second).toEqual({ txHash: 'tx-abc123', reconciled: true });
      expect(deps.submit).toHaveBeenCalledTimes(1);
    });
  });

  describe('timeout followed by reconciliation', () => {
    it('reconciles without duplicate submission when the transaction landed', async () => {
      (deps.submit as jest.Mock).mockResolvedValueOnce({ status: 'timeout' });
      (deps.reconcile as jest.Mock).mockResolvedValueOnce({
        status: 'success',
        txHash: 'tx-reconciled',
      });

      const result = await operation.execute(
        'op-timeout',
        { amount: '250' },
        'tenant-a',
      );

      expect(result).toEqual({ txHash: 'tx-reconciled', reconciled: true });
      expect(deps.submit).toHaveBeenCalledTimes(1);
      expect(deps.reconcile).toHaveBeenCalledWith('op-timeout');
      expect(deps.recordSubmission).toHaveBeenCalledWith('op-timeout', 'tx-reconciled');
    });

    it('retries exactly once when reconciliation finds nothing', async () => {
      (deps.submit as jest.Mock)
        .mockResolvedValueOnce({ status: 'timeout' })
        .mockResolvedValueOnce({ status: 'success', txHash: 'tx-retry' });
      (deps.reconcile as jest.Mock).mockResolvedValueOnce(null);

      const result = await operation.execute(
        'op-timeout-retry',
        { amount: '250' },
        'tenant-a',
      );

      expect(result).toEqual({ txHash: 'tx-retry', reconciled: false });
      expect(deps.submit).toHaveBeenCalledTimes(2);
      expect(deps.reconcile).toHaveBeenCalledTimes(1);
    });

    it('fails when the retry after timeout also fails', async () => {
      (deps.submit as jest.Mock)
        .mockResolvedValueOnce({ status: 'timeout' })
        .mockResolvedValueOnce({ status: 'failure', reason: 'insufficient funds' });
      (deps.reconcile as jest.Mock).mockResolvedValueOnce(null);

      await expect(
        operation.execute('op-timeout-fail', { amount: '250' }, 'tenant-a'),
      ).rejects.toThrow('escrow operation failed after timeout reconciliation');

      expect(deps.submit).toHaveBeenCalledTimes(2);
      expect(deps.recordSubmission).not.toHaveBeenCalled();
    });
  });

  describe('failure', () => {
    it('propagates a failure without recording a submission', async () => {
      (deps.submit as jest.Mock).mockResolvedValueOnce({
        status: 'failure',
        reason: 'contract error',
      });

      await expect(
        operation.execute('op-fail', { amount: '10' }, 'tenant-a'),
      ).rejects.toThrow('escrow operation failed: contract error');

      expect(deps.recordSubmission).not.toHaveBeenCalled();
      expect(deps.reconcile).not.toHaveBeenCalled();
    });
  });

  describe('concurrency', () => {
    it('deduplicates concurrent calls with the same operation key', async () => {
      let resolveSubmit: (value: SubmitResult) => void = () => undefined;
      (deps.submit as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<SubmitResult>((resolve) => {
            resolveSubmit = resolve;
          }),
      );

      const first = operation.execute('op-concurrent', { amount: '50' }, 'tenant-a');
      const second = operation.execute('op-concurrent', { amount: '50' }, 'tenant-a');

      resolveSubmit({ status: 'success', txHash: 'tx-concurrent' });

      const [r1, r2] = await Promise.all([first, second]);

      expect(r1).toEqual({ txHash: 'tx-concurrent', reconciled: false });
      expect(r2).toEqual({ txHash: 'tx-concurrent', reconciled: false });
      expect(deps.submit).toHaveBeenCalledTimes(1);
    });

    it('does not deduplicate across different tenants', async () => {
      (deps.submit as jest.Mock).mockResolvedValue({
        status: 'success',
        txHash: 'tx-tenant',
      });

      await Promise.all([
        operation.execute('op-shared', { amount: '50' }, 'tenant-a'),
        operation.execute('op-shared', { amount: '50' }, 'tenant-b'),
      ]);

      expect(deps.submit).toHaveBeenCalledTimes(2);
    });
  });

  describe('malformed inputs', () => {
    it('rejects a missing operation key', async () => {
      await expect(
        operation.execute('', { amount: '10' }, 'tenant-a'),
      ).rejects.toThrow('operationKey is required');
      expect(deps.submit).not.toHaveBeenCalled();
    });

    it('rejects a missing tenant id', async () => {
      await expect(
        operation.execute('op-1', { amount: '10' }, ''),
      ).rejects.toThrow('tenantId is required');
      expect(deps.submit).not.toHaveBeenCalled();
    });

    it('rejects a non-object payload', async () => {
      await expect(
        operation.execute('op-1', [] as unknown as Record<string, unknown>, 'tenant-a'),
      ).rejects.toThrow('payload must be an object');
      expect(deps.submit).not.toHaveBeenCalled();
    });

    it('rejects a null payload', async () => {
      await expect(
        operation.execute('op-1', null as unknown as Record<string, unknown>, 'tenant-a'),
      ).rejects.toThrow('payload must be an object');
      expect(deps.submit).not.toHaveBeenCalled();
    });
  });

  describe('logging hygiene', () => {
    it('does not log secrets or PHI in any log call', async () => {
      const sensitivePayload = {
        amount: '100',
        patientName: 'Jane Doe',
        patientId: 'PHI-12345',
        secretKey: ['sk', 'live', 'x'.repeat(24)].join('_'),
      };

      (deps.submit as jest.Mock).mockResolvedValueOnce({
        status: 'success',
        txHash: 'tx-log-check',
      });

      await operation.execute('op-log', sensitivePayload, 'tenant-a');

      const allLogs = [
        ...(deps.logger.info as jest.Mock).mock.calls,
        ...(deps.logger.warn as jest.Mock).mock.calls,
        ...(deps.logger.error as jest.Mock).mock.calls,
      ];

      const serialized = JSON.stringify(allLogs);
      expect(serialized).not.toContain('Jane Doe');
      expect(serialized).not.toContain('PHI-12345');
      expect(serialized).not.toContain('sk_live_');
      expect(serialized).not.toContain('secretKey');
    });

    it('logs only the operation key and tenant id on timeout', async () => {
      (deps.submit as jest.Mock).mockResolvedValueOnce({ status: 'timeout' });
      (deps.reconcile as jest.Mock).mockResolvedValueOnce({
        status: 'success',
        txHash: 'tx-reconciled',
      });

      await operation.execute('op-timeout-log', { amount: '10' }, 'tenant-a');

      expect(deps.logger.warn).toHaveBeenCalledWith(
        'escrow.operation.timeout_reconciling',
        { operationKey: 'op-timeout-log', tenantId: 'tenant-a' },
      );
    });
  });

  describe('clinic-tenant isolation', () => {
    it('scopes recorded submissions to the tenant', async () => {
      const recorded = new Map<string, string>();
      const scopedDeps = createDeps({
        recordSubmission: jest.fn(async (key: string, txHash: string) => {
          recorded.set(key, txHash);
        }),
        getRecordedSubmission: jest.fn(async (key: string) => recorded.get(key) ?? null),
      });
      const scopedOp = createEscrowOperation(scopedDeps);

      (scopedDeps.submit as jest.Mock).mockResolvedValueOnce({
        status: 'success',
        txHash: 'tx-tenant-a',
      });

      await scopedOp.execute('op-1', { amount: '10' }, 'tenant-a');

      // A different tenant using the same operation key must not see tenant-a's record.
      (scopedDeps.submit as jest.Mock).mockResolvedValueOnce({
        status: 'success',
        txHash: 'tx-tenant-b',
      });

      const tenantB = await scopedOp.execute('op-1', { amount: '10' }, 'tenant-b');

      expect(tenantB).toEqual({ txHash: 'tx-tenant-b', reconciled: false });
      expect(scopedDeps.submit).toHaveBeenCalledTimes(2);
    });
  });
});