import { ApiErrorCode } from '@health-watchers/types';
import { AppError } from '../utils/app-error';
import logger from '../utils/logger';

const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:3000'];
const DEFAULT_LOG_SAMPLE_WINDOW_MS = 60_000;
const DEFAULT_MAX_TRACKED_ORIGINS = 500;
const MAX_LOGGED_ORIGIN_LENGTH = 200;

export const GENERIC_CORS_DENIED_MESSAGE = 'Cross-origin request denied.';

/**
 * Structured error for rejected cross-origin requests.
 * Always maps to HTTP 403 without exposing the allow-list or origin rules.
 */
export class CorsError extends AppError {
  constructor(message = GENERIC_CORS_DENIED_MESSAGE) {
    super(message, 403, {
      severity: 'medium',
      category: 'authorization',
      code: ApiErrorCode.FORBIDDEN,
    });
    this.name = 'CorsError';
  }
}

/**
 * Identifies CORS rejection errors (both `CorsError` and legacy plain `Error`
 * instances prefixed with `CORS:` or `Socket.IO CORS:`).
 */
export function isCorsError(err: unknown): boolean {
  if (err instanceof CorsError) {
    return true;
  }
  if (err instanceof Error) {
    return (
      err.name === 'CorsError' ||
      err.message.startsWith('CORS:') ||
      err.message.startsWith('Socket.IO CORS:')
    );
  }
  return false;
}

/**
 * Parses a comma-separated `ALLOWED_ORIGINS` / `WEB_URL` env string into
 * trimmed, non-empty origin strings, falling back to `http://localhost:3000`.
 */
export function parseAllowedOrigins(raw?: string): string[] {
  const parsed = (raw || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  return parsed.length > 0 ? parsed : [...DEFAULT_ALLOWED_ORIGINS];
}

function sanitizeOriginForLog(origin: string): string {
  return Array.from(origin)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .slice(0, MAX_LOGGED_ORIGIN_LENGTH);
}

interface OriginLogState {
  lastLoggedAt: number;
  suppressedCount: number;
}

export interface CorsOriginValidatorOptions {
  allowedOrigins: readonly string[];
  logSampleWindowMs?: number;
  maxTrackedOrigins?: number;
  now?: () => number;
  source?: 'http' | 'socket';
}

export type CorsOriginCallback = (err: Error | null, allow?: boolean) => void;

/**
 * Builds a `cors` `origin` callback that:
 * - Allows requests without an `Origin` header (server-to-server, curl, mobile).
 * - Allows explicitly listed origins.
 * - Rejects disallowed origins cleanly with `callback(null, false)` so the
 *   `cors` middleware omits CORS headers instead of triggering a 500 error.
 * - Logs disallowed origins at `warn` with bounded per-origin rate-limited sampling.
 */
export function createCorsOriginValidator(
  options: CorsOriginValidatorOptions
): (origin: string | undefined, callback: CorsOriginCallback) => void {
  const allowedSet = new Set(options.allowedOrigins);
  const logSampleWindowMs = options.logSampleWindowMs ?? DEFAULT_LOG_SAMPLE_WINDOW_MS;
  const maxTrackedOrigins = options.maxTrackedOrigins ?? DEFAULT_MAX_TRACKED_ORIGINS;
  const now = options.now ?? Date.now;
  const source = options.source ?? 'http';
  const logStateByOrigin = new Map<string, OriginLogState>();

  return (origin: string | undefined, callback: CorsOriginCallback): void => {
    if (!origin || allowedSet.has(origin)) {
      callback(null, true);
      return;
    }

    const sanitizedOrigin = sanitizeOriginForLog(origin);
    const timestamp = now();
    const existing = logStateByOrigin.get(sanitizedOrigin);

    if (!existing) {
      if (logStateByOrigin.size >= maxTrackedOrigins) {
        const oldestKey = logStateByOrigin.keys().next().value;
        if (oldestKey !== undefined) {
          logStateByOrigin.delete(oldestKey);
        }
      }
      logStateByOrigin.set(sanitizedOrigin, { lastLoggedAt: timestamp, suppressedCount: 0 });
      logger.warn(
        { origin: sanitizedOrigin, source, suppressedCount: 0 },
        'CORS request blocked for disallowed origin'
      );
    } else if (timestamp - existing.lastLoggedAt >= logSampleWindowMs) {
      const suppressedCount = existing.suppressedCount;
      existing.lastLoggedAt = timestamp;
      existing.suppressedCount = 0;
      logger.warn(
        { origin: sanitizedOrigin, source, suppressedCount },
        'CORS request blocked for disallowed origin'
      );
    } else {
      existing.suppressedCount += 1;
    }

    callback(null, false);
  };
}
