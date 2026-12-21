import { Horizon } from '@stellar/stellar-sdk';
import logger from './logger.js';
import { register } from './metrics.js';
import client from 'prom-client';

// ── Prometheus metrics ────────────────────────────────────────────────────────

export const horizonEndpointHealth = new client.Gauge({
  name: 'horizon_endpoint_healthy',
  help: 'Whether a Horizon endpoint is healthy (1=healthy, 0=unhealthy)',
  labelNames: ['url'] as const,
  registers: [register],
});

export const horizonEndpointLatency = new client.Histogram({
  name: 'horizon_endpoint_latency_seconds',
  help: 'Horizon endpoint response latency in seconds',
  labelNames: ['url'] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register],
});

export const horizonFailoversTotal = new client.Counter({
  name: 'horizon_failovers_total',
  help: 'Total number of Horizon endpoint failovers',
  labelNames: ['from', 'to'] as const,
  registers: [register],
});

export const horizonCircuitBreakerState = new client.Gauge({
  name: 'horizon_circuit_breaker_open',
  help: 'Whether the circuit breaker for a Horizon endpoint is open (1=open, 0=closed)',
  labelNames: ['url'] as const,
  registers: [register],
});

export const horizonSequenceConflictsTotal = new client.Counter({
  name: 'horizon_sequence_conflicts_total',
  help: 'Total number of stale sequence-number (tx_bad_seq) conflicts observed',
  labelNames: ['account'] as const,
  registers: [register],
});

export const horizonSequenceRetriesTotal = new client.Counter({
  name: 'horizon_sequence_retries_total',
  help: 'Total number of sequence-number recovery retries attempted',
  labelNames: ['account'] as const,
  registers: [register],
});

export const horizonSequenceRetriesExhaustedTotal = new client.Counter({
  name: 'horizon_sequence_retries_exhausted_total',
  help: 'Total number of submissions that exhausted sequence-number recovery retries',
  labelNames: ['account'] as const,
  registers: [register],
});

export const horizonSequenceStateGauge = new client.Gauge({
  name: 'horizon_sequence_state',
  help: 'Last known next sequence number per source account (redacted label)',
  labelNames: ['account'] as const,
  registers: [register],
});

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Normalized asset descriptor used for DEX path discovery.
 * `assetType` follows Horizon conventions: 'native' for XLM, otherwise
 * 'credit_alphanum4' / 'credit_alphanum12'.
 */
export interface DexAsset {
  assetType: 'native' | 'credit_alphanum4' | 'credit_alphanum12';
  assetCode?: string;
  assetIssuer?: string;
}

/** A single hop in a conversion path (intermediate assets only). */
export interface DexPathAsset {
  assetType: string;
  assetCode?: string;
  assetIssuer?: string;
}

/** Normalized path record returned by the DEX path discovery helpers. */
export interface NormalizedPathRecord {
  sourceAmount: string;
  destinationAmount: string;
  path: DexPathAsset[];
  destinationAsset: DexPathAsset;
  sourceAsset: DexPathAsset;
}

interface HorizonEndpoint {
  url: string;
  healthy: boolean;
  lastChecked: number;
  latency: number;
  weight: number;
  // Circuit breaker state
  consecutiveFailures: number;
  circuitOpen: boolean;
  circuitOpenedAt: number;
}

const CIRCUIT_BREAKER_THRESHOLD = 5; // open after N consecutive failures
const CIRCUIT_BREAKER_RESET_MS = 60_000; // try again after 60 s
const SLOW_RESPONSE_THRESHOLD_MS = 5_000; // treat as failure if > 5 s
const HEALTH_CHECK_INTERVAL_MS = 30_000;
const HEALTH_CHECK_TIMEOUT_MS = 5_000;

// Sequence-number recovery tuning
const SEQUENCE_MAX_RETRIES = 4;
const SEQUENCE_BASE_BACKOFF_MS = 100;
const SEQUENCE_MAX_BACKOFF_MS = 2_000;

// ── Sequence-number recovery types ────────────────────────────────────────────

/** Minimal transaction-like shape required for sequence-number allocation. */
export interface SequencedTransaction {
  sequence: string;
  sign?: (...args: any[]) => any;
}

/** Result of a submission attempt, normalized across Horizon response shapes. */
export interface SubmissionResult {
  hash?: string;
  ledger?: number;
  successful?: boolean;
  result_codes?: {
    transaction?: string;
    operations?: string[];
  };
  [key: string]: unknown;
}

/**
 * Deterministic, retryable error surfaced when sequence-number recovery
 * exhausts its bounded retries. Callers can safely retry the whole submission.
 */
export class SequenceRecoveryError extends Error {
  public readonly code = 'SEQUENCE_RECOVERY_EXHAUSTED';
  public readonly retryable = true;
  public readonly attempts: number;
  public readonly account: string;

  constructor(account: string, attempts: number, cause?: Error) {
    super(
      `Sequence-number recovery exhausted after ${attempts} attempts for account ${redactAccount(account)}`
    );
    this.name = 'SequenceRecoveryError';
    this.attempts = attempts;
    this.account = redactAccount(account);
    if (cause) {
      (this as { cause?: Error }).cause = cause;
    }
  }
}

/** Raised when Horizon returns a malformed account/sequence payload. */
export class MalformedSequenceError extends Error {
  public readonly code = 'MALFORMED_SEQUENCE';
  public readonly retryable = false;

  constructor(reason: string) {
    super(`Malformed Horizon sequence response: ${reason}`);
    this.name = 'MalformedSequenceError';
  }
}

/**
 * Redact an account public key for safe logging/metrics. Keeps a short prefix
 * and suffix so operators can correlate without exposing the full identifier.
 */
export function redactAccount(account: string): string {
  if (!account || typeof account !== 'string') return 'unknown';
  if (account.length <= 8) return '***';
  return `${account.slice(0, 4)}…${account.slice(-4)}`;
}

function isStaleSequenceError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    message?: string;
    response?: { data?: { extras?: { result_codes?: { transaction?: string } } } };
    extras?: { result_codes?: { transaction?: string } };
  };
  const txCode =
    err.response?.data?.extras?.result_codes?.transaction ??
    err.extras?.result_codes?.transaction;
  if (txCode === 'tx_bad_seq') return true;
  const message = typeof err.message === 'string' ? err.message : '';
  return /tx_bad_seq/i.test(message);
}

function parseSequence(value: unknown): bigint {
  if (typeof value === 'string') {
    if (!/^\d+$/.test(value.trim())) {
      throw new MalformedSequenceError(`non-numeric sequence "${String(value).slice(0, 32)}"`);
    }
    return BigInt(value.trim());
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new MalformedSequenceError(`invalid numeric sequence "${String(value)}"`);
    }
    return BigInt(value);
  }
  throw new MalformedSequenceError('missing sequence');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── ResilientHorizonClient ────────────────────────────────────────────────────

class ResilientHorizonClient {
  private endpoints: HorizonEndpoint[];
  private currentIndex: number = 0;
  private healthCheckInterval: NodeJS.Timeout | null = null;

  constructor(horizonUrls: string[]) {
    this.endpoints = horizonUrls.map((url, i) => ({
      url,
      healthy: true,
      lastChecked: 0,
      latency: 0,
      weight: horizonUrls.length - i, // primary gets highest weight
      consecutiveFailures: 0,
      circuitOpen: false,
      circuitOpenedAt: 0,
    }));
  }

  // ── Circuit breaker helpers ─────────────────────────────────────────────────

  private isCircuitOpen(ep: HorizonEndpoint): boolean {
    if (!ep.circuitOpen) return false;
    // Half-open: allow a probe after reset window
    if (Date.now() - ep.circuitOpenedAt >= CIRCUIT_BREAKER_RESET_MS) {
      ep.circuitOpen = false;
      ep.consecutiveFailures = 0;
      horizonCircuitBreakerState.set({ url: ep.url }, 0);
      logger.info({ url: ep.url }, 'Horizon circuit breaker half-open — probing');
      return false;
    }
    return true;
  }

  private recordSuccess(ep: HorizonEndpoint, latencyMs: number): void {
    ep.healthy = true;
    ep.latency = latencyMs;
    ep.lastChecked = Date.now();
    ep.consecutiveFailures = 0;
    ep.circuitOpen = false;
    horizonEndpointHealth.set({ url: ep.url }, 1);
    horizonEndpointLatency.observe({ url: ep.url }, latencyMs / 1000);
    horizonCircuitBreakerState.set({ url: ep.url }, 0);
  }

  private recordFailure(ep: HorizonEndpoint, latencyMs: number): void {
    ep.healthy = false;
    ep.latency = latencyMs;
    ep.lastChecked = Date.now();
    ep.consecutiveFailures += 1;
    horizonEndpointHealth.set({ url: ep.url }, 0);

    if (ep.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD && !ep.circuitOpen) {
      ep.circuitOpen = true;
      ep.circuitOpenedAt = Date.now();
      horizonCircuitBreakerState.set({ url: ep.url }, 1);
      logger.warn(
        { url: ep.url, failures: ep.consecutiveFailures },
        'Horizon circuit breaker opened'
      );
    }
  }

  // ── Health check ────────────────────────────────────────────────────────────

  private async checkEndpointHealth(ep: HorizonEndpoint): Promise<void> {
    if (this.isCircuitOpen(ep)) return;

    const start = Date.now();
    try {
      const server = new Horizon.Server(ep.url);
      await Promise.race([
        server.feeStats(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout')), HEALTH_CHECK_TIMEOUT_MS)
        ),
      ]);

      const latency = Date.now() - start;
      if (latency > SLOW_RESPONSE_THRESHOLD_MS) {
        this.recordFailure(ep, latency);
        logger.warn({ url: ep.url, latency }, 'Horizon endpoint too slow — treating as failure');
      } else {
        this.recordSuccess(ep, latency);
        logger.info({ url: ep.url, latency }, 'Horizon endpoint healthy');
      }
    } catch (error) {
      this.recordFailure(ep, Date.now() - start);
      logger.warn({ url: ep.url, error: (error as Error).message }, 'Horizon endpoint unhealthy');
    }
  }

  private async runHealthChecks(): Promise<void> {
    await Promise.all(this.endpoints.map((ep) => this.checkEndpointHealth(ep)));

    if (!this.isEndpointUsable(this.endpoints[this.currentIndex])) {
      const next = this.selectEndpoint();
      this.switchEndpoint(next);
    }
  }

  // ── Endpoint selection (weighted round-robin among healthy endpoints) ────────

  private isEndpointUsable(ep: HorizonEndpoint): boolean {
    return ep.healthy && !this.isCircuitOpen(ep);
  }

  /**
   * Weighted selection: pick a random healthy endpoint weighted by `weight`.
   * Falls back to lowest-latency endpoint if none are healthy.
   */
  private selectEndpoint(): number {
    const usable = this.endpoints
      .map((ep, idx) => ({ ep, idx }))
      .filter(({ ep }) => this.isEndpointUsable(ep));

    if (usable.length === 0) {
      // All unhealthy — pick lowest latency
      let best = 0;
      for (let i = 1; i < this.endpoints.length; i++) {
        if (this.endpoints[i].latency < this.endpoints[best].latency) best = i;
      }
      return best;
    }

    const totalWeight = usable.reduce((s, { ep }) => s + ep.weight, 0);
    let rand = Math.random() * totalWeight;
    for (const { ep, idx } of usable) {
      rand -= ep.weight;
      if (rand <= 0) return idx;
    }
    return usable[usable.length - 1].idx;
  }

  private switchEndpoint(newIndex: number): void {
    if (newIndex === this.currentIndex) return;
    const from = this.endpoints[this.currentIndex].url;
    const to = this.endpoints[newIndex].url;
    logger.info({ from, to }, 'Switching Horizon endpoint');
    horizonFailoversTotal.inc({ from, to });
    this.currentIndex = newIndex;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  getServer(): Horizon.Server {
    return new Horizon.Server(this.endpoints[this.currentIndex].url);
  }

  // ── DEX path discovery ──────────────────────────────────────────────────────

  /**
   * Execute an operation against the current endpoint, applying the existing
   * failover / circuit-breaker logic and recording latency metrics.
   *
   * On failure the endpoint is marked unhealthy and the next usable endpoint is
   * selected before retrying (up to one retry per remaining endpoint).
   */
  private async executeWithFailover<T>(
    operation: (server: Horizon.Server) => Promise<T>,
    operationName: string
  ): Promise<T> {
    const attempted = new Set<number>();
    let lastError: Error | undefined;

    while (attempted.size < this.endpoints.length) {
      const index = this.currentIndex;
      const ep = this.endpoints[index];

      if (this.isCircuitOpen(ep)) {
        attempted.add(index);
        this.switchEndpoint(this.selectEndpoint());
        continue;
      }

      attempted.add(index);
      const start = Date.now();
      try {
        const result = await operation(new Horizon.Server(ep.url));
        this.recordSuccess(ep, Date.now() - start);
        return result;
      } catch (error) {
        const latency = Date.now() - start;
        lastError = error as Error;
        this.recordFailure(ep, latency);
        logger.warn(
          { url: ep.url, operation: operationName, error: lastError.message },
          'Horizon DEX operation failed'
        );
        this.switchEndpoint(this.selectEndpoint());
      }
    }

    throw lastError ?? new Error(`All Horizon endpoints failed for ${operationName}`);
  }

  private static toHorizonAsset(asset: DexAsset): any {
    if (asset.assetType === 'native') {
      return { isNative: () => true };
    }
    return {
      isNative: () => false,
      getCode: () => asset.assetCode,
      getIssuer: () => asset.assetIssuer,
    };
  }

  private static normalizePathAsset(asset: any): DexPathAsset {
    if (!asset) return { assetType: 'native' };
    const assetType: string = asset.asset_type ?? asset.assetType ?? 'native';
    if (assetType === 'native') return { assetType: 'native' };
    return {
      assetType,
      assetCode: asset.asset_code ?? asset.assetCode,
      assetIssuer: asset.asset_issuer ?? asset.assetIssuer,
    };
  }

  private static normalizePathRecord(
    record: any,
    sourceAsset: DexAsset,
    destinationAsset: DexAsset
  ): NormalizedPathRecord {
    return {
      sourceAmount: String(record.source_amount ?? record.sourceAmount ?? '0'),
      destinationAmount: String(record.destination_amount ?? record.destinationAmount ?? '0'),
      path: Array.isArray(record.path) ? record.path.map(ResilientHorizonClient.normalizePathAsset) : [],
      sourceAsset: ResilientHorizonClient.normalizePathAsset({
        asset_type: sourceAsset.assetType,
        asset_code: sourceAsset.assetCode,
        asset_issuer: sourceAsset.assetIssuer,
      }),
      destinationAsset: ResilientHorizonClient.normalizePathAsset({
        asset_type: destinationAsset.assetType,
        asset_code: destinationAsset.assetCode,
        asset_issuer: destinationAsset.assetIssuer,
      }),
    };
  }

  /**
   * Look up a transaction by hash on Horizon, using the resilient failover
   * path. A 404 response is treated as "not found" (the transaction may not
   * have been ingested yet), while malformed payloads raise a distinct error so
   * callers can distinguish them from transport failures.
   */
  async getTransactionByHash(hash: string): Promise<{
    found: boolean;
    successful: boolean;
    hash: string;
    ledger: number | null;
    createdAt: string | null;
  }> {
    if (!hash || typeof hash !== 'string') {
      throw new Error('Transaction hash is required');
    }

    try {
      const record = await this.executeWithFailover(
        (server) => server.transactions().transaction(hash).call(),
        'transaction'
      );

      if (!record || typeof record !== 'object') {
        throw new Error('Malformed transaction payload from Horizon');
      }

      const raw = record as any;
      const resolvedHash = raw.hash ?? raw.id;
      if (typeof resolvedHash !== 'string' || resolvedHash.length === 0) {
        throw new Error('Malformed transaction payload from Horizon: missing hash');
      }

      const ledgerValue = raw.ledger_attr ?? raw.ledger;
      const ledger =
        ledgerValue === undefined || ledgerValue === null
          ? null
          : Number.isFinite(Number(ledgerValue))
            ? Number(ledgerValue)
            : null;

      const createdAt = typeof raw.created_at === 'string' ? raw.created_at : null;

      return {
        found: true,
        successful: raw.successful === true,
        hash: resolvedHash,
        ledger,
        createdAt,
      };
    } catch (error) {
      const status = (error as any)?.response?.status ?? (error as any)?.status;
      if (status === 404) {
        return {
          found: false,
          successful: false,
          hash,
          ledger: null,
          createdAt: null,
        };
      }
      throw error;
    }
  }

  /**
   * Discover paths for a strict-send payment: the sender specifies the exact
   * source amount and Horizon returns the destination amounts achievable.
   */
  async findStrictSendPaths(
    sourceAsset: DexAsset,
    sourceAmount: string,
    destinationAssets: DexAsset[]
  ): Promise<NormalizedPathRecord[]> {
    if (destinationAssets.length === 0) return [];

    const records = await this.executeWithFailover(
      (server) =>
        server
          .strictSendPaths(
            ResilientHorizonClient.toHorizonAsset(sourceAsset) as any,
            sourceAmount,
            destinationAssets.map((a) => ResilientHorizonClient.toHorizonAsset(a) as any)
          )
          .call(),
      'strictSendPaths'
    );

    const rawRecords: any[] = (records as any)?.records ?? [];
    return rawRecords.map((record) => {
      const destAsset =
        destinationAssets.find(
          (a) =>
            (a.assetType === 'native' && record.destination_asset_type === 'native') ||
            (a.assetCode === record.destination_asset_code &&
              a.assetIssuer === record.destination_asset_issuer)
        ) ?? destinationAssets[0];
      return ResilientHorizonClient.normalizePathRecord(record, sourceAsset, destAsset);
    });
  }

  /**
   * Discover paths for a strict-receive payment: the receiver specifies the
   * exact destination amount and Horizon returns the source amounts required.
   */
  async findStrictReceivePaths(
    sourceAssets: DexAsset[],
    destinationAsset: DexAsset,
    destinationAmount: string
  ): Promise<NormalizedPathRecord[]> {
    if (sourceAssets.length === 0) return [];

    const records = await this.executeWithFailover(
      (server) =>
        server
          .strictReceivePaths(
            sourceAssets.map((a) => ResilientHorizonClient.toHorizonAsset(a) as any),
            ResilientHorizonClient.toHorizonAsset(destinationAsset) as any,
            destinationAmount
          )
          .call(),
      'strictReceivePaths'
    );

    const rawRecords: any[] = (records as any)?.records ?? [];
    return rawRecords.map((record) => {
      const srcAsset =
        sourceAssets.find(
          (a) =>
            (a.assetType === 'native' && record.source_asset_type === 'native') ||
            (a.assetCode === record.source_asset_code &&
              a.assetIssuer === record.source_asset_issuer)
        ) ?? sourceAssets[0];
      return ResilientHorizonClient.normalizePathRecord(record, srcAsset, destinationAsset);
    });
  }

  // ── Sequence-number coordination ────────────────────────────────────────────

  /**
   * Per-account promise-chain mutex. Only one submission per source account is
   * in flight at a time so concurrent workers cannot race on sequence numbers.
   */
  private accountLocks = new Map<string, Promise<unknown>>();

  /** Last known next sequence number per source account. */
  private sequenceCache = new Map<string, bigint>();

  private async withAccountLock<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.accountLocks.get(account) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.accountLocks.set(account, chained);

    try {
      await previous.catch(() => undefined);
      return await fn();
    } finally {
      release();
      // Clean up the map entry once this lock is the tail of the chain.
      if (this.accountLocks.get(account) === chained) {
        this.accountLocks.delete(account);
      }
    }
  }

  /**
   * Fetch the account from Horizon and reconcile the cached next sequence
   * number. Rejects malformed payloads without mutating cached state.
   */
  private async reconcileSequence(server: Horizon.Server, account: string): Promise<bigint> {
    const accountResponse = (await server.loadAccount(account)) as unknown as {
      sequence?: unknown;
      sequenceNumber?: unknown;
    };
    const rawSequence = accountResponse?.sequence ?? accountResponse?.sequenceNumber;
    const current = parseSequence(rawSequence);
    const next = current + 1n;
    this.sequenceCache.set(account, next);
    horizonSequenceStateGauge.set({ account: redactAccount(account) }, Number(next));
    return next;
  }

  /**
   * Allocate the next sequence number for `account`, fetching from Horizon when
   * no cached value exists. Serialized per account.
   */
  async allocateSequenceNumber(account: string): Promise<string> {
    return this.withAccountLock(account, async () => {
      const cached = this.sequenceCache.get(account);
      if (cached !== undefined) {
        const next = cached + 1n;
        this.sequenceCache.set(account, next);
        horizonSequenceStateGauge.set({ account: redactAccount(account) }, Number(next));
        return next.toString();
      }
      const server = this.getServer();
      const next = await this.reconcileSequence(server, account);
      return next.toString();
    });
  }

  /** Reset cached sequence state for an account (e.g. after a terminal error). */
  resetSequenceState(account: string): void {
    this.sequenceCache.delete(account);
  }

  /**
   * Submit a transaction for `account` with sequence-number recovery.
   *
   * - Serializes submissions per account via a promise-chain mutex.
   * - Allocates/reconciles the next sequence number before submission.
   * - On `tx_bad_seq`, re-fetches the account, reconciles local state, and
   *   retries with bounded exponential backoff.
   * - Throws a deterministic, retryable {@link SequenceRecoveryError} once
   *   retries are exhausted.
   */
  async submitTransactionWithSequenceRecovery<T extends SequencedTransaction>(
    account: string,
    buildTransaction: (sequence: string) => Promise<T> | T,
    submit: (tx: T, server: Horizon.Server) => Promise<SubmissionResult>,
    operationName = 'submitTransaction'
  ): Promise<SubmissionResult> {
    return this.withAccountLock(account, async () => {
      const redacted = redactAccount(account);
      let lastError: Error | undefined;

      for (let attempt = 0; attempt <= SEQUENCE_MAX_RETRIES; attempt++) {
        const server = this.getServer();
        let sequence: string;
        try {
          sequence = await this.allocateSequenceNumber(account);
        } catch (error) {
          if (error instanceof MalformedSequenceError) throw error;
          lastError = error as Error;
          if (attempt === SEQUENCE_MAX_RETRIES) break;
          await sleep(this.backoffDelay(attempt));
          continue;
        }

        try {
          const tx = await buildTransaction(sequence);
          return await submit(tx, server);
        } catch (error) {
          lastError = error as Error;
          if (!isStaleSequenceError(error)) {
            throw error;
          }

          horizonSequenceConflictsTotal.inc({ account: redacted });
          logger.warn(
            { account: redacted, attempt, operation: operationName },
            'Stale sequence number detected — reconciling and retrying'
          );

          // Invalidate cache and reconcile from Horizon before retrying.
          this.sequenceCache.delete(account);
          try {
            await this.reconcileSequence(server, account);
          } catch (reconcileError) {
            if (reconcileError instanceof MalformedSequenceError) throw reconcileError;
            lastError = reconcileError as Error;
          }

          if (attempt === SEQUENCE_MAX_RETRIES) break;

          horizonSequenceRetriesTotal.inc({ account: redacted });
          await sleep(this.backoffDelay(attempt));
        }
      }

      horizonSequenceRetriesExhaustedTotal.inc({ account: redacted });
      logger.error(
        { account: redacted, operation: operationName, attempts: SEQUENCE_MAX_RETRIES + 1 },
        'Sequence-number recovery exhausted'
      );
      throw new SequenceRecoveryError(account, SEQUENCE_MAX_RETRIES + 1, lastError);
    });
  }

  private backoffDelay(attempt: number): number {
    const delay = SEQUENCE_BASE_BACKOFF_MS * Math.pow(2, attempt);
    return Math.min(delay, SEQUENCE_MAX_BACKOFF_MS);
  }

  /**
   * Fetch the current network fee stats from Horizon, using the existing
   * failover / circuit-breaker logic and latency metrics.
   *
   * Returns a normalized fee rate (stroops per operation) derived from the
   * network's fee stats so the fee calculator can recalculate stale estimates.
   * Throws if the response is malformed or contains no usable fee data.
   */
  async getFeeStats(): Promise<{
    feeRate: number;
    baseFee: number;
    p50: number;
    p90: number;
    p99: number;
    maxFee: number;
    lastLedgerBaseFee: number;
    ledgerCapacityUsage: number;
  }> {
    const stats = await this.executeWithFailover(
      (server) => server.feeStats(),
      'feeStats'
    );

    const raw = stats as any;
    if (!raw || typeof raw !== 'object') {
      throw new Error('Malformed Horizon fee stats response');
    }

    const toNumber = (value: unknown): number | undefined => {
      if (value === null || value === undefined) return undefined;
      const n = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };

    const baseFee = toNumber(raw.last_ledger_base_fee ?? raw.lastLedgerBaseFee);
    const p50 = toNumber(raw.fee_charged?.p50 ?? raw.feeCharged?.p50);
    const p90 = toNumber(raw.fee_charged?.p90 ?? raw.feeCharged?.p90);
    const p99 = toNumber(raw.fee_charged?.p99 ?? raw.feeCharged?.p99);
    const maxFee = toNumber(raw.max_fee?.p99 ?? raw.maxFee?.p99 ?? raw.max_fee?.max);
    const lastLedgerBaseFee = toNumber(raw.last_ledger_base_fee ?? raw.lastLedgerBaseFee);
    const ledgerCapacityUsage = toNumber(raw.ledger_capacity_usage ?? raw.ledgerCapacityUsage);

    if (baseFee === undefined && p50 === undefined && p90 === undefined && p99 === undefined) {
      throw new Error('Horizon fee stats response missing fee data');
    }

    // Prefer the p90 fee charged as the recommended fee rate; fall back to
    // base fee or p50 when the percentile is unavailable.
    const feeRate = p90 ?? baseFee ?? p50 ?? p99 ?? 0;

    return {
      feeRate,
      baseFee: baseFee ?? feeRate,
      p50: p50 ?? feeRate,
      p90: p90 ?? feeRate,
      p99: p99 ?? feeRate,
      maxFee: maxFee ?? feeRate,
      lastLedgerBaseFee: lastLedgerBaseFee ?? baseFee ?? feeRate,
      ledgerCapacityUsage: ledgerCapacityUsage ?? 0,
    };
  }

  getCurrentEndpoint(): HorizonEndpoint {
    return this.endpoints[this.currentIndex];
  }

  getEndpointsStatus(): HorizonEndpoint[] {
    return this.endpoints;
  }

  startHealthChecks(): void {
    if (this.healthCheckInterval) return;
    logger.info('Starting Horizon health checks');
    this.runHealthChecks();
    this.healthCheckInterval = setInterval(() => this.runHealthChecks(), HEALTH_CHECK_INTERVAL_MS);
  }

  stopHealthChecks(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
      logger.info('Stopped Horizon health checks');
    }
  }

  async getNetworkStatus(): Promise<{
    currentEndpoint: string;
    latency: number;
    endpoints: Array<{
      url: string;
      healthy: boolean;
      latency: number;
      circuitOpen: boolean;
      consecutiveFailures: number;
    }>;
    stellarStatus: { status: string; incidents: number } | null;
  }> {
    const current = this.getCurrentEndpoint();
    let stellarStatus = null;

    try {
      const response = await fetch('https://status.stellar.org/api/v2/status.json', {
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const data = (await response.json()) as any;
        stellarStatus = {
          status: data.status?.indicator || 'unknown',
          incidents: data.incidents?.length || 0,
        };
      }
    } catch (error) {
      logger.warn({ error: (error as Error).message }, 'Failed to fetch Stellar status');
    }

    return {
      currentEndpoint: current.url,
      latency: current.latency,
      endpoints: this.endpoints.map((ep) => ({
        url: ep.url,
        healthy: ep.healthy,
        latency: ep.latency,
        circuitOpen: ep.circuitOpen,
        consecutiveFailures: ep.consecutiveFailures,
      })),
      stellarStatus,
    };
  }
}

export default ResilientHorizonClient;
