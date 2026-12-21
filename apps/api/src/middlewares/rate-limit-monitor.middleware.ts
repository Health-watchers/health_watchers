import { Request, Response, NextFunction } from 'express';
import logger from '../utils/logger';

/**
 * Rate limit monitoring middleware — Issue #1048
 *
 * Wraps response to detect 429 status codes and log structured events
 * for monitoring dashboards and alerting. Captures IP, path, method,
 * and user context when a rate limit is triggered.
 *
 * Mount this BEFORE rate-limit middleware so it can observe the response.
 */

/**
 * Allowed shape for clinic and role identifiers.
 * Identifiers are used in Redis key construction and structured logs, so
 * they must be constrained to a safe, collision-free character set.
 */
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Normalizes an identifier for safe use in logs and key contexts.
 *
 * - Returns `null` for missing, non-string, or malformed values so raw
 *   attacker-controlled input is never emitted.
 * - Trims surrounding whitespace before validation.
 * - Rejects values that could cause Redis key collisions (e.g. containing
 *   `:`, `*`, `?`, `[`, `]`, whitespace, or control characters).
 */
export function normalizeIdentifier(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (!SAFE_IDENTIFIER_PATTERN.test(trimmed)) {
    return null;
  }

  return trimmed;
}

/**
 * Normalizes a role identifier. Roles are lower-cased to avoid case-based
 * collisions in key construction and log aggregation.
 */
export function normalizeRole(value: unknown): string | null {
  const normalized = normalizeIdentifier(value);
  return normalized === null ? null : normalized.toLowerCase();
}

export function rateLimitMonitor(req: Request, res: Response, next: NextFunction): void {
  const originalJson = res.json.bind(res);

  res.json = function monitoredJson(body: unknown) {
    if (res.statusCode === 429) {
      const user = (req as any).user;
      const rawClinicId = user?.clinicId;
      const rawRole = user?.role;

      const clinicId = normalizeIdentifier(rawClinicId);
      const role = normalizeRole(rawRole);

      // Track malformed identifiers without leaking raw values.
      const malformedIdentifiers: string[] = [];
      if (rawClinicId !== undefined && rawClinicId !== null && clinicId === null) {
        malformedIdentifiers.push('clinicId');
      }
      if (rawRole !== undefined && rawRole !== null && role === null) {
        malformedIdentifiers.push('role');
      }

      logger.warn(
        {
          event: 'rate_limit_exceeded',
          ip: req.ip,
          path: req.path,
          method: req.method,
          userId: normalizeIdentifier(user?.userId) ?? null,
          clinicId,
          role,
          malformedIdentifiers: malformedIdentifiers.length > 0 ? malformedIdentifiers : undefined,
          userAgent: req.headers['user-agent'] ?? null,
          xForwardedFor: req.headers['x-forwarded-for'] ?? null,
          retryAfter: res.getHeader('retry-after') ?? null,
        },
        '[rate-limit-monitor] rate limit exceeded'
      );
    }
    return originalJson(body);
  };

  next();
}