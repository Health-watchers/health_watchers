/**
 * Centralized Redis key construction utility.
 *
 * All Redis keys that embed tenant, role, user, patient, or API-key
 * identifiers MUST be built through this module. Identifiers are validated
 * against a strict allowlist and then encoded so that delimiter characters
 * (e.g. `:`) can never be injected to forge or collide with another key.
 *
 * Tenant isolation: the clinic identifier is always the first tenant-scoped
 * segment after the namespace, and every identifier is percent-encoded with
 * `encodeURIComponent` after validation, so a clinic id can never contain a
 * raw `:` and therefore can never impersonate a different namespace segment.
 */

/** Maximum length of a raw identifier before encoding. */
export const MAX_IDENTIFIER_LENGTH = 128;

/**
 * Strict allowlist for identifiers: ASCII letters, digits, and a small set of
 * safe separator characters. Notably `:` is NOT allowed, which prevents
 * delimiter injection into Redis keys.
 */
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._@-]+$/;

/**
 * Error thrown when an identifier cannot be safely used in a Redis key.
 * The message intentionally never includes the raw identifier value so that
 * potentially sensitive values (e.g. patient ids) do not leak into logs.
 */
export class InvalidRedisKeyIdentifierError extends Error {
  public readonly identifierKind: string;

  constructor(identifierKind: string, reason: string) {
    super(`Invalid Redis key identifier for "${identifierKind}": ${reason}`);
    this.name = 'InvalidRedisKeyIdentifierError';
    this.identifierKind = identifierKind;
  }
}

/**
 * Validate and encode a single identifier segment.
 *
 * - Rejects non-string, empty, or whitespace-only values.
 * - Rejects values longer than {@link MAX_IDENTIFIER_LENGTH}.
 * - Rejects values containing characters outside the strict allowlist.
 * - Returns the percent-encoded form for safe concatenation into keys.
 *
 * @param value Raw identifier value.
 * @param kind Human-readable identifier kind used in error messages.
 */
export function encodeIdentifier(value: unknown, kind: string): string {
  if (typeof value !== 'string') {
    throw new InvalidRedisKeyIdentifierError(kind, 'must be a string');
  }

  const trimmed = value.trim();

  if (trimmed.length === 0) {
    throw new InvalidRedisKeyIdentifierError(kind, 'must not be empty');
  }

  if (trimmed.length > MAX_IDENTIFIER_LENGTH) {
    throw new InvalidRedisKeyIdentifierError(
      kind,
      `must not exceed ${MAX_IDENTIFIER_LENGTH} characters`,
    );
  }

  if (!IDENTIFIER_PATTERN.test(trimmed)) {
    throw new InvalidRedisKeyIdentifierError(
      kind,
      'contains disallowed characters',
    );
  }

  // Percent-encode defensively. With the allowlist above this is a no-op for
  // valid input, but it guarantees delimiter safety if the allowlist changes.
  return encodeURIComponent(trimmed);
}

/**
 * Normalize an identifier by trimming and lowercasing it. Useful for
 * case-insensitive identifiers such as roles or API-key prefixes.
 */
export function normalizeIdentifier(value: unknown, kind: string): string {
  if (typeof value !== 'string') {
    throw new InvalidRedisKeyIdentifierError(kind, 'must be a string');
  }
  return encodeIdentifier(value.trim().toLowerCase(), kind);
}

/** Validate and encode a clinic identifier (tenant scope). */
export function encodeClinicId(clinicId: unknown): string {
  return encodeIdentifier(clinicId, 'clinicId');
}

/** Validate and encode a role identifier. */
export function encodeRoleId(role: unknown): string {
  return normalizeIdentifier(role, 'role');
}

/** Validate and encode a user identifier. */
export function encodeUserId(userId: unknown): string {
  return encodeIdentifier(userId, 'userId');
}

/** Validate and encode a patient identifier. */
export function encodePatientId(patientId: unknown): string {
  return encodeIdentifier(patientId, 'patientId');
}

/** Validate and encode an API-key identifier (e.g. key id or hash prefix). */
export function encodeApiKeyId(apiKeyId: unknown): string {
  return encodeIdentifier(apiKeyId, 'apiKeyId');
}

/**
 * Validate and encode a limiter name. Limiter names are code-defined, but we
 * still validate them to keep the key namespace predictable.
 */
export function encodeLimiterName(limiter: unknown): string {
  return normalizeIdentifier(limiter, 'limiter');
}

/**
 * Validate and encode a rate-limit window token (e.g. `1m`, `60s`, `hour`).
 */
export function encodeWindow(window: unknown): string {
  return normalizeIdentifier(window, 'window');
}

/**
 * Build a rate-limit key scoped to a clinic.
 * Shape: `rl:<limiter>:clinic:<encodedClinicId>`
 */
export function buildClinicRateLimitKey(
  limiter: string,
  clinicId: unknown,
): string {
  return `rl:${encodeLimiterName(limiter)}:clinic:${encodeClinicId(clinicId)}`;
}

/**
 * Build a rate-limit key scoped to a role within a clinic.
 * Shape: `rl:<limiter>:clinic:<encodedClinicId>:role:<encodedRole>`
 */
export function buildRoleRateLimitKey(
  limiter: string,
  clinicId: unknown,
  role: unknown,
): string {
  return `rl:${encodeLimiterName(limiter)}:clinic:${encodeClinicId(
    clinicId,
  )}:role:${encodeRoleId(role)}`;
}

/**
 * Build a rate-limit key scoped to a user within a clinic.
 * Shape: `rl:<limiter>:clinic:<encodedClinicId>:user:<encodedUserId>`
 */
export function buildUserRateLimitKey(
  limiter: string,
  clinicId: unknown,
  userId: unknown,
): string {
  return `rl:${encodeLimiterName(limiter)}:clinic:${encodeClinicId(
    clinicId,
  )}:user:${encodeUserId(userId)}`;
}

/**
 * Build a rate-limit key scoped to an API key and window.
 * Shape: `apikey:rl:<encodedApiKeyId>:<encodedWindow>`
 */
export function buildApiKeyRateLimitKey(
  apiKeyId: unknown,
  window: unknown,
): string {
  return `apikey:rl:${encodeApiKeyId(apiKeyId)}:${encodeWindow(window)}`;
}

/**
 * Build an export key scoped to a clinic.
 * Shape: `export:clinic:<encodedClinicId>`
 */
export function buildClinicExportKey(clinicId: unknown): string {
  return `export:clinic:${encodeClinicId(clinicId)}`;
}

/**
 * Build an export key scoped to a patient within a clinic.
 * Shape: `export:clinic:<encodedClinicId>:patient:<encodedPatientId>`
 */
export function buildPatientExportKey(
  clinicId: unknown,
  patientId: unknown,
): string {
  return `export:clinic:${encodeClinicId(clinicId)}:patient:${encodePatientId(
    patientId,
  )}`;
}

/**
 * Build an arbitrary namespaced bucket key from validated segments.
 *
 * Each segment is validated and encoded, and segments are joined with `:`.
 * This is the escape hatch for keys that do not fit the dedicated builders;
 * it still guarantees delimiter safety and tenant isolation.
 *
 * @param namespace Leading namespace segment (e.g. `rl`, `export`).
 * @param segments Additional key segments, in order.
 */
export function buildBucketKey(
  namespace: string,
  ...segments: Array<string | number>
): string {
  const encodedNamespace = encodeIdentifier(namespace, 'namespace');
  if (segments.length === 0) {
    return encodedNamespace;
  }

  const encodedSegments = segments.map((segment, index) =>
    encodeIdentifier(String(segment), `segment[${index}]`),
  );

  return [encodedNamespace, ...encodedSegments].join(':');
}