import logger from '@api/utils/logger';
import { cache } from '@api/services/cache.service';

export interface StampedeOptions {
  /** Bypass cached read and recompute, while still coalescing concurrent refreshes. */
  forceRefresh?: boolean;
  /** Distributed lock TTL in seconds (when Redis setIfAbsent is available). */
  lockTtlSeconds?: number;
  /** Maximum time a follower waits for a remote lock holder before falling back. */
  maxLockWaitMs?: number;
  /** Poll interval while waiting for a remote lock holder to populate the cache. */
  pollIntervalMs?: number;
}

export interface StampedeMetrics {
  hits: number;
  misses: number;
  coalesced: number;
  leaderExecutions: number;
  lockWaits: number;
  activeInFlight: number;
}

export interface CacheAdapter {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  del?(key: string): Promise<void>;
  setIfAbsent?(key: string, value: unknown, ttlSeconds: number): Promise<boolean | null>;
}

const DEFAULT_LOCK_TTL_SECONDS = 15;
const DEFAULT_MAX_LOCK_WAIT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Prevents cache stampedes on expensive aggregate queries by combining:
 * 1. In-process singleflight promise coalescing (exact 1 loader call per key per burst).
 * 2. Optional cross-instance Redis NX lock coordination when `setIfAbsent` is available.
 */
export class CacheStampedeGuard {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private metrics = {
    hits: 0,
    misses: 0,
    coalesced: 0,
    leaderExecutions: 0,
    lockWaits: 0,
  };

  constructor(private readonly adapter: CacheAdapter = cache) {}

  async getOrLoad<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
    options: StampedeOptions = {}
  ): Promise<T> {
    const forceRefresh = options.forceRefresh === true;

    if (!forceRefresh) {
      const cached = await this.adapter.get<T>(key);
      if (cached !== null && cached !== undefined) {
        this.metrics.hits++;
        return cached;
      }
    }

    const flightKey = forceRefresh ? `refresh:${key}` : key;
    const existingFlight = this.inFlight.get(flightKey) as Promise<T> | undefined;
    if (existingFlight) {
      this.metrics.coalesced++;
      return existingFlight;
    }

    this.metrics.misses++;
    const promise = this.loadAsLeaderOrFollower(key, ttlSeconds, loader, options).finally(() => {
      if (this.inFlight.get(flightKey) === promise) {
        this.inFlight.delete(flightKey);
      }
    });

    this.inFlight.set(flightKey, promise);
    return promise;
  }

  private async loadAsLeaderOrFollower<T>(
    key: string,
    ttlSeconds: number,
    loader: () => Promise<T>,
    options: StampedeOptions
  ): Promise<T> {
    const forceRefresh = options.forceRefresh === true;
    const lockKey = `${key}:__stampede_lock`;
    const lockTtl = options.lockTtlSeconds ?? DEFAULT_LOCK_TTL_SECONDS;
    const maxWaitMs = options.maxLockWaitMs ?? DEFAULT_MAX_LOCK_WAIT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

    let acquiredDistributedLock = false;

    if (!forceRefresh && typeof this.adapter.setIfAbsent === 'function') {
      const claimed = await this.adapter.setIfAbsent(lockKey, '1', lockTtl);
      if (claimed === true) {
        acquiredDistributedLock = true;
      } else if (claimed === false) {
        this.metrics.lockWaits++;
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
          await sleep(pollIntervalMs);
          const populated = await this.adapter.get<T>(key);
          if (populated !== null && populated !== undefined) {
            this.metrics.hits++;
            return populated;
          }
        }
        logger.warn({ key }, '[cache-stampede] Lock wait timed out; computing fallback');
      }
    }

    try {
      this.metrics.leaderExecutions++;
      const value = await loader();
      await this.adapter.set(key, value, ttlSeconds);
      return value;
    } finally {
      if (acquiredDistributedLock && typeof this.adapter.del === 'function') {
        await this.adapter.del(lockKey).catch(() => undefined);
      }
    }
  }

  getMetrics(): StampedeMetrics {
    return {
      ...this.metrics,
      activeInFlight: this.inFlight.size,
    };
  }

  reset(): void {
    this.inFlight.clear();
    this.metrics = {
      hits: 0,
      misses: 0,
      coalesced: 0,
      leaderExecutions: 0,
      lockWaits: 0,
    };
  }
}

export const dashboardStampedeGuard = new CacheStampedeGuard();
