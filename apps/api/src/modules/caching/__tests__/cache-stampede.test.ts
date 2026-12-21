jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('@api/modules/patients/models/patient.model', () => ({
  PatientModel: { countDocuments: jest.fn(), find: jest.fn() },
}));

jest.mock('@api/modules/encounters/encounter.model', () => ({
  EncounterModel: { countDocuments: jest.fn(), find: jest.fn() },
}));

jest.mock('@api/modules/payments/models/payment-record.model', () => ({
  PaymentRecordModel: { countDocuments: jest.fn(), find: jest.fn() },
}));

jest.mock('@api/modules/auth/models/user.model', () => ({
  UserModel: { countDocuments: jest.fn() },
}));

const mockStore = new Map<string, unknown>();
jest.mock('@api/services/cache.service', () => ({
  cache: {
    get: jest.fn(async (key: string) => mockStore.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      mockStore.set(key, value);
    }),
    del: jest.fn(async (key: string) => {
      mockStore.delete(key);
    }),
  },
}));

import { Request, Response } from 'express';
import { CacheStampedeGuard, type CacheAdapter, dashboardStampedeGuard } from '../cache-stampede.service';
import { AdvancedCachingService } from '@api/services/advanced-caching.service';
import { PatientModel } from '@api/modules/patients/models/patient.model';
import { EncounterModel } from '@api/modules/encounters/encounter.model';
import { PaymentRecordModel } from '@api/modules/payments/models/payment-record.model';
import { UserModel } from '@api/modules/auth/models/user.model';
import { getStats } from '@api/modules/dashboard/dashboard.controller';

function makeQueryChain(items: unknown[] = []) {
  return {
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(items),
  };
}

function makeRes() {
  const res: Partial<Response> = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return res as jest.Mocked<Response>;
}

describe('CacheStampedeGuard (#2036)', () => {
  beforeEach(() => {
    mockStore.clear();
    dashboardStampedeGuard.reset();
    jest.clearAllMocks();
  });

  it('coalesces 25 concurrent cache misses for the same key into a single loader execution', async () => {
    const store = new Map<string, unknown>();
    const adapter: CacheAdapter = {
      get: jest.fn(async <T>(k: string) => (store.get(k) as T | undefined) ?? null),
      set: jest.fn(async (k: string, v: unknown) => {
        store.set(k, v);
      }),
    };

    const guard = new CacheStampedeGuard(adapter);
    const loader = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { totalPatients: 42 };
    });

    const results = await Promise.all(
      Array.from({ length: 25 }, () => guard.getOrLoad('clinic-1:dashboard:stats', 300, loader))
    );

    expect(loader).toHaveBeenCalledTimes(1);
    expect(adapter.set).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toEqual({ totalPatients: 42 });
    }

    const metrics = guard.getMetrics();
    expect(metrics.leaderExecutions).toBe(1);
    expect(metrics.coalesced).toBe(24);
    expect(metrics.activeInFlight).toBe(0);
  });

  it('maintains clinic-tenant isolation across distinct keys', async () => {
    const store = new Map<string, unknown>();
    const adapter: CacheAdapter = {
      get: jest.fn(async <T>(k: string) => (store.get(k) as T | undefined) ?? null),
      set: jest.fn(async (k: string, v: unknown) => {
        store.set(k, v);
      }),
    };

    const guard = new CacheStampedeGuard(adapter);
    const [a, b] = await Promise.all([
      guard.getOrLoad('clinic-a:dashboard:stats', 300, async () => ({ clinic: 'A' })),
      guard.getOrLoad('clinic-b:dashboard:stats', 300, async () => ({ clinic: 'B' })),
    ]);

    expect(a).toEqual({ clinic: 'A' });
    expect(b).toEqual({ clinic: 'B' });
  });

  it('coalesces concurrent forceRefresh storms and clears in-flight state on error', async () => {
    const store = new Map<string, unknown>([['k', { stale: true }]]);
    const adapter: CacheAdapter = {
      get: jest.fn(async <T>(k: string) => (store.get(k) as T | undefined) ?? null),
      set: jest.fn(async (k: string, v: unknown) => {
        store.set(k, v);
      }),
    };

    const guard = new CacheStampedeGuard(adapter);
    const failingLoader = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('Mongo timeout');
    });

    await expect(
      Promise.all([
        guard.getOrLoad('k', 300, failingLoader, { forceRefresh: true }),
        guard.getOrLoad('k', 300, failingLoader, { forceRefresh: true }),
      ])
    ).rejects.toThrow('Mongo timeout');

    expect(failingLoader).toHaveBeenCalledTimes(1);
    expect(guard.getMetrics().activeInFlight).toBe(0);

    // Subsequent call should recover and populate fresh cache
    const recovered = await guard.getOrLoad(
      'k',
      300,
      async () => ({ fresh: true }),
      { forceRefresh: true }
    );
    expect(recovered).toEqual({ fresh: true });
    expect(store.get('k')).toEqual({ fresh: true });
  });

  it('waits on distributed lock when setIfAbsent indicates another instance is computing', async () => {
    const store = new Map<string, unknown>();
    let calls = 0;

    const adapter: CacheAdapter = {
      get: jest.fn(async <T>(k: string) => (store.get(k) as T | undefined) ?? null),
      set: jest.fn(async (k: string, v: unknown) => {
        store.set(k, v);
      }),
      del: jest.fn(async (k: string) => {
        store.delete(k);
      }),
      setIfAbsent: jest.fn(async () => {
        calls++;
        // Simulate another worker holding the lock, populating cache after 60ms
        if (calls === 1) {
          setTimeout(() => {
            store.set('dist:key', { fromOtherWorker: true });
          }, 60);
        }
        return false;
      }),
    };

    const guard = new CacheStampedeGuard(adapter);
    const localLoader = jest.fn(async () => ({ fromLocal: true }));

    const result = await guard.getOrLoad('dist:key', 300, localLoader, {
      pollIntervalMs: 25,
      maxLockWaitMs: 500,
    });

    expect(result).toEqual({ fromOtherWorker: true });
    expect(localLoader).not.toHaveBeenCalled();
  });
});

describe('AdvancedCachingService.getWithStampedeLock (#2036)', () => {
  it('coalesces slow (>100ms) concurrent cache misses and enforces TTL', async () => {
    const caching = new AdvancedCachingService();
    const loader = jest.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 160));
      return { aggregated: 123 };
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        caching.getWithStampedeLock('slow-key', loader, { ttlSeconds: 60 })
      )
    );

    expect(loader).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r).toEqual({ aggregated: 123 });
    }
    expect(caching.getDebugInfo().locks).toBe(0);

    // Expired entry should return null
    await caching.set('short-lived', { v: 1 }, { ttlSeconds: 0.01 });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(await caching.get('short-lived')).toBeNull();
  });
});

describe('Dashboard getStats — concurrent cache miss stampede protection', () => {
  beforeEach(() => {
    mockStore.clear();
    dashboardStampedeGuard.reset();
    jest.clearAllMocks();

    (PatientModel.countDocuments as jest.Mock).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 35));
      return 12;
    });
    (EncounterModel.countDocuments as jest.Mock).mockResolvedValue(4);
    (PaymentRecordModel.countDocuments as jest.Mock).mockResolvedValue(2);
    (UserModel.countDocuments as jest.Mock).mockResolvedValue(3);
    (PatientModel.find as jest.Mock).mockReturnValue(makeQueryChain([]));
    (EncounterModel.find as jest.Mock).mockReturnValue(makeQueryChain([]));
    (PaymentRecordModel.find as jest.Mock).mockReturnValue(makeQueryChain([]));
  });

  it('executes dashboard aggregate DB queries only once under concurrent cold-cache requests', async () => {
    const responses = Array.from({ length: 8 }, () => makeRes());

    await Promise.all(
      responses.map((res) =>
        getStats(
          {
            user: { clinicId: 'clinic-stampede', role: 'CLINIC_ADMIN', userId: 'admin-1' },
            query: {},
          } as unknown as Request,
          res
        )
      )
    );

    expect(PatientModel.countDocuments).toHaveBeenCalledTimes(1);
    for (const res of responses) {
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'success',
          data: expect.objectContaining({
            stats: expect.objectContaining({ todayPatients: 12 }),
          }),
        })
      );
    }
  });
});
