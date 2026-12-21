import mongoose from 'mongoose';
import { config } from '@health-watchers/config';

/**
 * Connect to MongoDB with explicit connection-pool options.
 * Safe to call multiple times — skips if already connected.
 *
 * Retryable failover behavior is preserved: the driver's own server
 * selection and retryable-writes/reads handle transient primary changes,
 * and we do not cache a failed connection attempt so a subsequent call
 * can re-establish the connection after a replica-set failover.
 */
export async function connectDB(): Promise<void> {
  if (mongoose.connection.readyState !== 0) return; // already connected / connecting

  await mongoose.connect(config.mongoUri, {
    maxPoolSize: config.mongoMaxPool, // configurable via MONGO_MAX_POOL_SIZE
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
    // Preserve graceful handling of replica-set failover: allow the driver
    // to retry retryable reads/writes and re-select a new primary.
    retryReads: true,
    retryWrites: true,
  });
}

/**
 * Returns a short string describing the current Mongoose connection state.
 *
 * Never includes connection strings, hostnames, credentials, or any other
 * internal identifiers — safe to surface from health/readiness endpoints.
 */
export function dbState(): 'connected' | 'disconnected' | 'connecting' | 'disconnecting' {
  const states: Record<number, 'connected' | 'disconnected' | 'connecting' | 'disconnecting'> = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };
  return states[mongoose.connection.readyState] ?? 'disconnected';
}

/**
 * Returns true when the connection is ready to serve traffic.
 * During a replica-set failover the driver may briefly report a
 * non-connected state; callers should treat this as a transient
 * condition (e.g. 503) rather than a hard failure.
 */
export function isDbReady(): boolean {
  return mongoose.connection.readyState === 1;
}