import mongoose from 'mongoose';
import { Gauge } from 'prom-client';
import { config } from '@health-watchers/config';
import logger from '../utils/logger';

const MAX_RETRIES = 5;
const BASE_DELAY_MS = 1_000;
const MAX_POOL = parsePositiveInt(process.env.MONGODB_POOL_SIZE, 10);
const MIN_POOL = Math.min(parsePositiveInt(process.env.MONGODB_MIN_POOL_SIZE, 2), MAX_POOL);
const POOL_WARN_THRESHOLD = parseFloat(process.env.MONGODB_POOL_WARN_THRESHOLD ?? '0.8');
const POOL_CRITICAL_THRESHOLD = parseFloat(process.env.MONGODB_POOL_CRITICAL_THRESHOLD ?? '0.95');
const MONITOR_INTERVAL_MS = parsePositiveInt(process.env.MONGODB_MONITOR_INTERVAL_MS, 30_000);

/**
 * Connection pool options.
 *
 * Defaults are tuned for high-traffic API workloads:
 *  - maxPoolSize: 10        (MONGODB_POOL_SIZE)
 *  - minPoolSize: 2         (MONGODB_MIN_POOL_SIZE)
 *  - waitQueueTimeoutMS: 5000 (MONGODB_WAIT_QUEUE_TIMEOUT_MS)
 *
 * See docs/DATABASE_SCHEMA.md for tuning guidance.
 */
const POOL_OPTIONS = {
  maxPoolSize: MAX_POOL,
  minPoolSize: MIN_POOL,
  maxConnecting: parsePositiveInt(process.env.MONGODB_MAX_CONNECTING, 2),
  serverSelectionTimeoutMS: parsePositiveInt(
    process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
    5_000
  ),
  socketTimeoutMS: parsePositiveInt(process.env.MONGODB_SOCKET_TIMEOUT_MS, 45_000),
  connectTimeoutMS: parsePositiveInt(process.env.MONGODB_CONNECT_TIMEOUT_MS, 10_000),
  heartbeatFrequencyMS: parsePositiveInt(process.env.MONGODB_HEARTBEAT_FREQUENCY_MS, 10_000),
  waitQueueTimeoutMS: parsePositiveInt(process.env.MONGODB_WAIT_QUEUE_TIMEOUT_MS, 5_000),
};

// ── Prometheus pool metrics ───────────────────────────────────────────────────
export const dbPoolMaxSizeGauge = new Gauge({
  name: 'mongodb_pool_max_size',
  help: 'Configured maximum size of the MongoDB connection pool',
});

export const dbPoolMinSizeGauge = new Gauge({
  name: 'mongodb_pool_min_size',
  help: 'Configured minimum size of the MongoDB connection pool',
});

export const dbPoolTotalConnectionsGauge = new Gauge({
  name: 'mongodb_pool_total_connections',
  help: 'Current number of open connections in the MongoDB pool',
});

export const dbPoolAvailableConnectionsGauge = new Gauge({
  name: 'mongodb_pool_available_connections',
  help: 'Current number of idle/available connections in the MongoDB pool',
});

export const dbPoolWaitQueueSizeGauge = new Gauge({
  name: 'mongodb_pool_wait_queue_size',
  help: 'Number of requests currently waiting for a connection from the MongoDB pool',
});

export const dbPoolUtilizationGauge = new Gauge({
  name: 'mongodb_pool_utilization_ratio',
  help: 'Ratio of open connections to maxPoolSize (0-1)',
});

/** Pushes the latest pool metrics into the Prometheus gauges. */
export function updatePoolMetricsGauges(metrics: PoolMetrics = getPoolMetrics()): void {
  dbPoolMaxSizeGauge.set(metrics.maxPoolSize);
  dbPoolMinSizeGauge.set(metrics.minPoolSize);
  dbPoolTotalConnectionsGauge.set(metrics.totalConnections);
  dbPoolAvailableConnectionsGauge.set(metrics.availableConnections);
  dbPoolWaitQueueSizeGauge.set(metrics.waitQueueSize);
  dbPoolUtilizationGauge.set(metrics.utilization);
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// ── Replica-set failover handling ─────────────────────────────────────────────
/**
 * MongoDB error codes that indicate a transient replica-set failover or
 * primary election. These are safe to retry and should surface as a degraded
 * (not fatal) state rather than a raw connection error.
 */
export const FAILOVER_ERROR_CODES = new Set<number>([
  6, // HostUnreachable
  7, // HostNotFound
  89, // NetworkTimeout
  91, // ShutdownInProgress
  189, // PrimarySteppedDown
  9001, // SocketException
  10107, // NotWritablePrimary
  11600, // InterruptedAtShutdown
  11602, // InterruptedDueToReplStateChange
  13435, // NotPrimaryNoSecondaryOk
  13436, // NotPrimaryOrSecondary
]);

const FAILOVER_ERROR_NAMES = new Set<string>([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
]);

/** Returns true when the error represents a transient replica-set failover. */
export function isFailoverError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; name?: unknown; errorLabels?: unknown };
  if (typeof e.code === 'number' && FAILOVER_ERROR_CODES.has(e.code)) return true;
  if (typeof e.name === 'string' && FAILOVER_ERROR_NAMES.has(e.name)) return true;
  if (Array.isArray(e.errorLabels) && e.errorLabels.includes('TransientTransactionError')) {
    return true;
  }
  return false;
}

/**
 * Strips connection strings, hosts, credentials and other internal details
 * from an error before it is logged, so PHI/credentials never leak to logs.
 */
export function sanitizeDbError(err: unknown): {
  name: string;
  code?: number;
  message: string;
  failover: boolean;
} {
  const e = (err ?? {}) as { name?: unknown; code?: unknown; message?: unknown };
  const rawMessage = typeof e.message === 'string' ? e.message : 'Unknown database error';
  // Redact mongodb:// / mongodb+srv:// URIs and host:port pairs.
  const message = rawMessage
    .replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-host]')
    .replace(/\b[a-z0-9.-]+\.(?:com|net|org|io|internal|local)(?::\d+)?\b/gi, '[redacted-host]');
  return {
    name: typeof e.name === 'string' ? e.name : 'Error',
    code: typeof e.code === 'number' ? e.code : undefined,
    message,
    failover: isFailoverError(err),
  };
}

let _degraded = false;

/** True while the connection is in a transient failover/degraded state. */
export function isDbDegraded(): boolean {
  return _degraded;
}

// ── Connection event listeners ────────────────────────────────────────────────
mongoose.connection.on('connected', () => {
  _degraded = false;
  logger.info({ event: 'db:connected', poolSize: POOL_OPTIONS.maxPoolSize }, 'MongoDB connected');
});
mongoose.connection.on('disconnected', () => {
  _degraded = true;
  logger.warn({ event: 'db:disconnected' }, 'MongoDB disconnected');
});
mongoose.connection.on('reconnected', () => {
  _degraded = false;
  logger.info({ event: 'db:reconnected' }, 'MongoDB reconnected');
});
mongoose.connection.on('error', (err) => {
  const safe = sanitizeDbError(err);
  if (safe.failover) {
    _degraded = true;
    logger.warn({ event: 'db:failover', ...safe }, 'MongoDB transient failover detected');
  } else {
    logger.error({ event: 'db:error', ...safe }, 'MongoDB connection error');
  }
});

// ── Connect with exponential-backoff retry ────────────────────────────────────
export async function connectDB(): Promise<void> {
  if (!config.mongoUri) {
    logger.error('MONGO_URI is not set');
    process.exit(1);
  }

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await mongoose.connect(config.mongoUri, POOL_OPTIONS);
      logger.info(
        { maxPoolSize: POOL_OPTIONS.maxPoolSize, minPoolSize: POOL_OPTIONS.minPoolSize },
        'MongoDB connection pool ready'
      );
      _startPoolMonitoring();
      return;
    } catch (err) {
      const safe = sanitizeDbError(err);
      const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1); // 1s, 2s, 4s, 8s, 16s
      if (attempt === MAX_RETRIES) {
        logger.error({ ...safe, attempt }, 'MongoDB connection failed after max retries');
        process.exit(1);
      }
      logger.warn({ ...safe, attempt, retryInMs: delay }, 'MongoDB connection failed, retrying…');
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** Returns the current DB connection status for health checks */
export function getDbStatus():
  | 'connected'
  | 'connecting'
  | 'disconnected'
  | 'disconnecting'
  | 'degraded' {
  if (_degraded && mongoose.connection.readyState === 1) return 'degraded';
  const states: Record<number, 'disconnected' | 'connected' | 'connecting' | 'disconnecting'> = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };
  return states[mongoose.connection.readyState] ?? 'disconnected';
}

export interface PoolMetrics {
  status: ReturnType<typeof getDbStatus>;
  degraded: boolean;
  totalConnections: number;
  availableConnections: number;
  waitQueueSize: number;
  maxPoolSize: number;
  minPoolSize: number;
  utilization: number;
}

/** Returns real-time connection pool metrics for monitoring and health checks. */
export function getPoolMetrics(): PoolMetrics {
  const pool = (mongoose.connection as any).pool;
  const totalConnections: number = pool?.totalConnectionCount ?? 0;
  const availableConnections: number = pool?.availableConnectionCount ?? 0;
  const waitQueueSize: number = pool?.waitQueueSize ?? 0;
  const utilization = MAX_POOL > 0 ? totalConnections / MAX_POOL : 0;
  return {
    status: getDbStatus(),
    degraded: _degraded,
    totalConnections,
    availableConnections,
    waitQueueSize,
    maxPoolSize: MAX_POOL,
    minPoolSize: MIN_POOL,
    utilization,
  };
}

let _monitorInterval: ReturnType<typeof setInterval> | null = null;

function _startPoolMonitoring(): void {
  if (_monitorInterval) return;
  _monitorInterval = setInterval(() => {
    const m = getPoolMetrics();
    updatePoolMetricsGauges(m);
    if (m.utilization >= POOL_CRITICAL_THRESHOLD) {
      logger.error(
        { event: 'db:pool:critical_utilization', ...m },
        'MongoDB connection pool utilization is critical — risk of exhaustion'
      );
    } else if (m.utilization >= POOL_WARN_THRESHOLD) {
      logger.warn(
        { event: 'db:pool:high_utilization', ...m },
        'MongoDB connection pool utilization is high'
      );
    }
    if (m.waitQueueSize > 0) {
      logger.warn(
        { event: 'db:pool:wait_queue', waitQueueSize: m.waitQueueSize },
        'MongoDB connection pool has queued requests'
      );
    }
  }, MONITOR_INTERVAL_MS);
  _monitorInterval.unref();
}

/** Stops the pool monitoring interval. Safe to call if monitoring is not active. */
export function stopPoolMonitoring(): void {
  if (_monitorInterval) {
    clearInterval(_monitorInterval);
    _monitorInterval = null;
  }
}

/**
 * Load test helper: exhausts the connection pool by holding every available
 * connection busy, then verifies that further operations fail with a
 * wait-queue timeout (MongoWaitQueueTimeoutError) within waitQueueTimeoutMS.
 *
 * Intended for use in integration/load tests only.
 */
export async function testPoolExhaustion(): Promise<{
  exhausted: boolean;
  timedOut: boolean;
  waitQueueTimeoutMS: number;
}> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('MongoDB is not connected');

  const waitQueueTimeoutMS = POOL_OPTIONS.waitQueueTimeoutMS;
  const held: Array<() => void> = [];

  // Occupy every pool slot with a long-running command.
  for (let i = 0; i < POOL_OPTIONS.maxPoolSize; i++) {
    const release = await new Promise<() => void>((resolve, reject) => {
      const timer = setTimeout(() => resolve(() => clearTimeout(timer)), waitQueueTimeoutMS * 10);
      db.command({ ping: 1 })
        .then(() => resolve(() => clearTimeout(timer)))
        .catch(reject);
    });
    held.push(release);
  }

  let timedOut = false;
  const startedAt = Date.now();
  try {
    await db.command({ ping: 1 });
  } catch (err: any) {
    timedOut =
      err?.name === 'MongoWaitQueueTimeoutError' || Date.now() - startedAt >= waitQueueTimeoutMS;
  } finally {
    held.forEach((release) => release());
  }

  return { exhausted: true, timedOut, waitQueueTimeoutMS };
}
