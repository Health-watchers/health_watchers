import logger from '../utils/logger';

/**
 * Raised when an identifier used to build a Redis key is missing, malformed, or
 * otherwise unsafe. Callers must treat this as a client error (never retry with
 * the raw value) so that tenant isolation cannot be bypassed.
 */
export class InvalidRateLimitKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRateLimitKeyError';
  }
}

export interface RateLimitKeyScope {
  /** Clinic (tenant) identifier. Required for tenant-scoped keys. */
  clinicId?: string;
  /** Role identifier, when the limit applies to a specific role. */
  role?: string;
  /** User identifier, when the limit applies to a specific user. */
  userId?: string;
  /** Client IP address, when the limit applies to an anonymous caller. */
  ip?: string;
}

const MAX_IDENTIFIER_LENGTH = 128;
// Only allow a conservative, URL/key-safe character set. Anything else (colons,
// whitespace, wildcards, control characters) could collide with key separators
// or be used for cache eviction/scanning patterns.
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._@-]+$/;

function assertSafeIdentifier(name: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new InvalidRateLimitKeyError(`Rate limit key identifier "${name}" must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new InvalidRateLimitKeyError(`Rate limit key identifier "${name}" must not be empty`);
  }
  if (trimmed.length > MAX_IDENTIFIER_LENGTH) {
    throw new InvalidRateLimitKeyError(
      `Rate limit key identifier "${name}" exceeds maximum length of ${MAX_IDENTIFIER_LENGTH}`
    );
  }
  if (!SAFE_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new InvalidRateLimitKeyError(
      `Rate limit key identifier "${name}" contains unsupported characters`
    );
  }
  return trimmed;
}

/**
 * Builds a namespaced, collision-resistant Redis key from validated identifiers.
 * Raw identifiers are never embedded directly: each segment is validated and
 * prefixed so that clinic/role/user scopes cannot be confused with one another.
 */
export function buildRateLimitKey(
  namespace: string,
  scope: RateLimitKeyScope,
  suffix?: string
): string {
  const safeNamespace = assertSafeIdentifier('namespace', namespace);
  const segments: string[] = ['rl', safeNamespace];

  if (scope.clinicId !== undefined) {
    segments.push(`clinic:${assertSafeIdentifier('clinicId', scope.clinicId)}`);
  }
  if (scope.role !== undefined) {
    segments.push(`role:${assertSafeIdentifier('role', scope.role)}`);
  }
  if (scope.userId !== undefined) {
    segments.push(`user:${assertSafeIdentifier('userId', scope.userId)}`);
  }
  if (scope.ip !== undefined) {
    segments.push(`ip:${assertSafeIdentifier('ip', scope.ip)}`);
  }

  if (segments.length === 2) {
    throw new InvalidRateLimitKeyError(
      'Rate limit key scope must include at least one of clinicId, role, userId, or ip'
    );
  }

  if (suffix !== undefined) {
    segments.push(assertSafeIdentifier('suffix', suffix));
  }

  return segments.join(':');
}

export enum SubscriptionTier {
  FREE = 'free',
  BASIC = 'basic',
  PREMIUM = 'premium',
  ENTERPRISE = 'enterprise',
}

export interface RateLimitConfig {
  tier: SubscriptionTier;
  requestsPerMinute: number;
  requestsPerHour: number;
  requestsPerDay: number;
  burstSize: number;
  concurrentRequests: number;
}

export interface RateLimitViolation {
  userId?: string;
  ip: string;
  endpoint: string;
  timestamp: Date;
  limitType: 'minute' | 'hour' | 'day' | 'burst';
}

const TIER_CONFIGS: Record<SubscriptionTier, RateLimitConfig> = {
  [SubscriptionTier.FREE]: {
    tier: SubscriptionTier.FREE,
    requestsPerMinute: 10,
    requestsPerHour: 100,
    requestsPerDay: 1000,
    burstSize: 5,
    concurrentRequests: 2,
  },
  [SubscriptionTier.BASIC]: {
    tier: SubscriptionTier.BASIC,
    requestsPerMinute: 30,
    requestsPerHour: 500,
    requestsPerDay: 5000,
    burstSize: 15,
    concurrentRequests: 5,
  },
  [SubscriptionTier.PREMIUM]: {
    tier: SubscriptionTier.PREMIUM,
    requestsPerMinute: 100,
    requestsPerHour: 2000,
    requestsPerDay: 20000,
    burstSize: 50,
    concurrentRequests: 20,
  },
  [SubscriptionTier.ENTERPRISE]: {
    tier: SubscriptionTier.ENTERPRISE,
    requestsPerMinute: 500,
    requestsPerHour: 10000,
    requestsPerDay: 100000,
    burstSize: 200,
    concurrentRequests: 100,
  },
};

export class AdvancedRateLimitingService {
  private violations: Map<string, RateLimitViolation[]> = new Map();
  private adaptiveThresholds: Map<string, number> = new Map();
  private requestCounts: Map<string, { timestamp: number; count: number }> = new Map();

  getTierConfig(tier: SubscriptionTier): RateLimitConfig {
    return TIER_CONFIGS[tier];
  }

  async checkRateLimit(
    key: string,
    tier: SubscriptionTier,
    limitType: 'minute' | 'hour' | 'day' = 'minute'
  ): Promise<{
    allowed: boolean;
    remaining: number;
    resetTime: number;
    reason?: string;
  }> {
    const safeKey = assertSafeIdentifier('key', key);
    const config = this.getTierConfig(tier);
    const limit =
      limitType === 'minute'
        ? config.requestsPerMinute
        : limitType === 'hour'
          ? config.requestsPerHour
          : config.requestsPerDay;

    const now = Date.now();
    const windowMs = limitType === 'minute' ? 60000 : limitType === 'hour' ? 3600000 : 86400000;

    const current = this.requestCounts.get(safeKey) || { timestamp: now, count: 0 };

    if (now - current.timestamp > windowMs) {
      current.timestamp = now;
      current.count = 1;
      this.requestCounts.set(safeKey, current);
      return {
        allowed: true,
        remaining: limit - 1,
        resetTime: current.timestamp + windowMs,
      };
    }

    if (current.count >= limit) {
      return {
        allowed: false,
        remaining: 0,
        resetTime: current.timestamp + windowMs,
        reason: `${limitType} rate limit exceeded`,
      };
    }

    current.count++;
    this.requestCounts.set(safeKey, current);

    return {
      allowed: true,
      remaining: Math.max(0, limit - current.count),
      resetTime: current.timestamp + windowMs,
    };
  }

  async checkAdaptiveRateLimit(
    key: string,
    baseLimit: number,
    errorRate: number
  ): Promise<{
    allowed: boolean;
    adjustedLimit: number;
    reason?: string;
  }> {
    assertSafeIdentifier('key', key);

    // Reduce limit if error rate is high
    if (errorRate > 0.5) {
      const adjustedLimit = Math.ceil(baseLimit * 0.5);
      return {
        allowed: baseLimit > adjustedLimit,
        adjustedLimit,
        reason: 'High error rate detected, limit reduced to 50%',
      };
    }

    // Restore limit if error rate is low
    if (errorRate < 0.1) {
      const adjustedLimit = Math.ceil(baseLimit * 1.2);
      return {
        allowed: true,
        adjustedLimit,
      };
    }

    return {
      allowed: true,
      adjustedLimit: baseLimit,
    };
  }

  async checkBurstAllowance(
    key: string,
    tier: SubscriptionTier,
    currentLoad: number
  ): Promise<{
    allowed: boolean;
    burstRemaining: number;
  }> {
    const safeKey = assertSafeIdentifier('key', key);
    const config = this.getTierConfig(tier);
    const burstKey = buildRateLimitKey('burst', { userId: safeKey });
    const current = this.requestCounts.get(burstKey) || { timestamp: Date.now(), count: 0 };
    const now = Date.now();

    // Reset burst every 5 minutes
    if (now - current.timestamp > 5 * 60 * 1000) {
      current.timestamp = now;
      current.count = 0;
    }

    const burstAllowed = current.count < config.burstSize;
    if (burstAllowed && currentLoad > 0.8) {
      current.count++;
      this.requestCounts.set(burstKey, current);
    }

    return {
      allowed: burstAllowed,
      burstRemaining: Math.max(0, config.burstSize - current.count),
    };
  }

  recordViolation(violation: RateLimitViolation): void {
    const key = this.resolveViolationKey(violation);
    const violations = this.violations.get(key) || [];
    violations.push(violation);

    // Keep last 100 violations per key
    if (violations.length > 100) {
      violations.shift();
    }

    this.violations.set(key, violations);
    logger.warn(
      {
        key,
        endpoint: violation.endpoint,
        limitType: violation.limitType,
      },
      '[rate-limit] Violation recorded'
    );
  }

  getViolations(key: string, hoursBack: number = 24): RateLimitViolation[] {
    const safeKey = assertSafeIdentifier('key', key);
    const violations = this.violations.get(safeKey) || [];
    const cutoff = new Date(Date.now() - hoursBack * 60 * 60 * 1000);
    return violations.filter((v) => v.timestamp >= cutoff);
  }

  private resolveViolationKey(violation: RateLimitViolation): string {
    if (violation.userId !== undefined) {
      return buildRateLimitKey('violation', { userId: violation.userId });
    }
    if (violation.ip !== undefined) {
      return buildRateLimitKey('violation', { ip: violation.ip });
    }
    throw new InvalidRateLimitKeyError(
      'Rate limit violation must include a valid userId or ip identifier'
    );
  }

  getBypassList(): Set<string> {
    const bypassList = new Set<string>();
    // Add internal service IPs/keys here
    return bypassList;
  }

  async isInternalService(key: string): Promise<boolean> {
    const safeKey = assertSafeIdentifier('key', key);
    return this.getBypassList().has(safeKey);
  }

  resetCounters(): void {
    this.requestCounts.clear();
    this.violations.clear();
    this.adaptiveThresholds.clear();
    logger.info('[rate-limit] Counters reset');
  }

  getMetrics() {
    return {
      activeKeys: this.requestCounts.size,
      totalViolations: Array.from(this.violations.values()).reduce((sum, v) => sum + v.length, 0),
      violatedKeys: this.violations.size,
    };
  }
}

export const advancedRateLimiting = new AdvancedRateLimitingService();
