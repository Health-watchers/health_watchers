import { DexOperationRunner } from '../operations/dex-operation-runner';
import type {
  HorizonTradeResponse,
  TradeRecord,
  TradeStatus,
} from '../operations/dex-operation-runner';

type HorizonClient = {
  submitTrade: jest.Mock<Promise<HorizonTradeResponse>, [string]>;
  fetchTrade: jest.Mock<Promise<HorizonTradeResponse | null>, [string]>;
};

type TradeStore = {
  get: jest.Mock<TradeRecord | undefined, [string]>;
  save: jest.Mock<void, [TradeRecord]>;
};

type Logger = {
  info: jest.Mock<void, [string, Record<string, unknown>?]>;
  warn: jest.Mock<void, [string, Record<string, unknown>?]>;
  error: jest.Mock<void, [string, Record<string, unknown>?]>;
};

const createMocks = () => {
  const horizon: HorizonClient = {
    submitTrade: jest.fn(),
    fetchTrade: jest.fn(),
  };
  const store: TradeStore = {
    get: jest.fn(),
    save: jest.fn(),
  };
  const logger: Logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return { horizon, store, logger };
};

const makeTrade = (overrides: Partial<TradeRecord> = {}): TradeRecord => ({
  id: 'trade-1',
  status: 'pending' as TradeStatus,
  amount: '100.0000000',
  asset: 'XLM',
  createdAt: '2024-01-01T00:00:00.000Z',
  ...overrides,
});

const makeHorizonResponse = (
  overrides: Partial<HorizonTradeResponse> = {},
): HorizonTradeResponse => ({
  id: 'horizon-trade-1',
  status: 'confirmed',
  hash: 'abc123',
  ledger: 42,
  ...overrides,
});

describe('DexOperationRunner', () => {
  let mocks: ReturnType<typeof createMocks>;
  let runner: DexOperationRunner;

  beforeEach(() => {
    mocks = createMocks();
    runner = new DexOperationRunner({
      horizon: mocks.horizon as unknown as ConstructorParameters<
        typeof DexOperationRunner
      >[0]['horizon'],
      store: mocks.store as unknown as ConstructorParameters<
        typeof DexOperationRunner
      >[0]['store'],
      logger: mocks.logger as unknown as ConstructorParameters<
        typeof DexOperationRunner
      >[0]['logger'],
      timeoutMs: 50,
      pollIntervalMs: 5,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('successful trade confirmation', () => {
    it('transitions a pending trade to confirmed when Horizon confirms it', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(makeHorizonResponse());

      const result = await runner.run(trade.id);

      expect(result.status).toBe('confirmed');
      expect(mocks.store.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: trade.id, status: 'confirmed' }),
      );
      expect(mocks.logger.error).not.toHaveBeenCalled();
    });

    it('is idempotent when the trade is already confirmed', async () => {
      const trade = makeTrade({ status: 'confirmed' });
      mocks.store.get.mockReturnValue(trade);

      const result = await runner.run(trade.id);

      expect(result.status).toBe('confirmed');
      expect(mocks.horizon.submitTrade).not.toHaveBeenCalled();
      expect(mocks.store.save).not.toHaveBeenCalled();
    });
  });

  describe('Horizon failure response', () => {
    it('transitions a pending trade to failed when Horizon returns a failure', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(
        makeHorizonResponse({ status: 'failed' }),
      );

      const result = await runner.run(trade.id);

      expect(result.status).toBe('failed');
      expect(mocks.store.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: trade.id, status: 'failed' }),
      );
    });

    it('transitions to failed when Horizon rejects the submission', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockRejectedValue(new Error('horizon down'));

      const result = await runner.run(trade.id);

      expect(result.status).toBe('failed');
      expect(mocks.store.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: trade.id, status: 'failed' }),
      );
    });
  });

  describe('no-response timeout', () => {
    it('transitions out of pending when Horizon never responds', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockImplementation(
        () => new Promise<HorizonTradeResponse>(() => undefined),
      );

      const result = await runner.run(trade.id);

      expect(result.status).not.toBe('pending');
      expect(['failed', 'timed_out', 'unknown']).toContain(result.status);
      expect(mocks.store.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: trade.id,
          status: expect.not.stringMatching(/^pending$/),
        }),
      );
    });

    it('reconciles via fetchTrade when submission times out but Horizon has the trade', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockImplementation(
        () => new Promise<HorizonTradeResponse>(() => undefined),
      );
      mocks.horizon.fetchTrade.mockResolvedValue(makeHorizonResponse());

      const result = await runner.run(trade.id);

      expect(result.status).toBe('confirmed');
      expect(mocks.store.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: trade.id, status: 'confirmed' }),
      );
    });
  });

  describe('concurrent submissions', () => {
    it('only submits once for concurrent runs of the same trade', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(makeHorizonResponse());

      const [first, second] = await Promise.all([
        runner.run(trade.id),
        runner.run(trade.id),
      ]);

      expect(first.status).toBe('confirmed');
      expect(second.status).toBe('confirmed');
      expect(mocks.horizon.submitTrade).toHaveBeenCalledTimes(1);
    });

    it('does not leave the trade pending after concurrent runs', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(
        makeHorizonResponse({ status: 'failed' }),
      );

      await Promise.all([runner.run(trade.id), runner.run(trade.id)]);

      const savedStatuses = mocks.store.save.mock.calls.map(
        ([record]) => record.status,
      );
      expect(savedStatuses.length).toBeGreaterThan(0);
      expect(savedStatuses).not.toContain('pending');
    });
  });

  describe('malformed Horizon payloads', () => {
    it('transitions to failed on a malformed Horizon response', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(
        {} as unknown as HorizonTradeResponse,
      );

      const result = await runner.run(trade.id);

      expect(result.status).toBe('failed');
      expect(mocks.store.save).toHaveBeenCalledWith(
        expect.objectContaining({ id: trade.id, status: 'failed' }),
      );
    });

    it('handles a null Horizon response without leaving the trade pending', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(
        null as unknown as HorizonTradeResponse,
      );

      const result = await runner.run(trade.id);

      expect(result.status).not.toBe('pending');
    });

    it('handles an unknown status value from Horizon', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(
        makeHorizonResponse({ status: 'mystery' as unknown as string }),
      );

      const result = await runner.run(trade.id);

      expect(result.status).not.toBe('pending');
    });
  });

  describe('logging hygiene', () => {
    it('does not log secrets or PHI on success or failure', async () => {
      const trade = makeTrade();
      mocks.store.get.mockReturnValue(trade);
      mocks.horizon.submitTrade.mockResolvedValue(
        makeHorizonResponse({ status: 'failed' }),
      );

      await runner.run(trade.id);

      const allLogs = [
        ...mocks.logger.info.mock.calls,
        ...mocks.logger.warn.mock.calls,
        ...mocks.logger.error.mock.calls,
      ];

      const serialized = JSON.stringify(allLogs);
      expect(serialized).not.toMatch(/secret|password|token|api[_-]?key/i);
      expect(serialized).not.toMatch(/patient|diagnosis|ssn|dob/i);
    });
  });
});