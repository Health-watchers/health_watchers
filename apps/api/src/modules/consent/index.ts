import { Injectable } from '@nestjs/common';

/**
 * Structured denial reasons for delegated patient portal consent validation.
 * These codes are safe to surface to callers and logs (no PHI or internal identifiers).
 */
export enum ConsentDenialReason {
  MISSING_GRANT = 'MISSING_GRANT',
  MALFORMED_GRANT = 'MALFORMED_GRANT',
  REVOKED = 'REVOKED',
  EXPIRED = 'EXPIRED',
  TENANT_MISMATCH = 'TENANT_MISMATCH',
  CLINIC_MISMATCH = 'CLINIC_MISMATCH',
  NO_DELEGATION = 'NO_DELEGATION',
}

export interface ConsentGrant {
  id: string;
  patientId: string;
  tenantId: string;
  clinicId: string;
  status: 'active' | 'revoked' | 'expired' | string;
  grantedAt: Date | string;
  expiresAt?: Date | string | null;
  revokedAt?: Date | string | null;
  delegatedToUserId?: string | null;
  delegationId?: string | null;
}

export interface DelegatedPortalReadContext {
  tenantId: string;
  clinicId: string;
  patientId: string;
  requestingUserId: string;
  delegationId?: string | null;
  now?: Date;
}

export interface ConsentValidationResult {
  allowed: boolean;
  reason?: ConsentDenialReason;
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const toValidDate = (value: unknown): Date | null => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
};

/**
 * Validates that a consent grant is structurally sound.
 * Returns false for missing or malformed grant input.
 */
export const isWellFormedGrant = (grant: unknown): grant is ConsentGrant => {
  if (grant === null || typeof grant !== 'object') {
    return false;
  }
  const candidate = grant as Record<string, unknown>;
  return (
    isNonEmptyString(candidate.id) &&
    isNonEmptyString(candidate.patientId) &&
    isNonEmptyString(candidate.tenantId) &&
    isNonEmptyString(candidate.clinicId) &&
    isNonEmptyString(candidate.status) &&
    toValidDate(candidate.grantedAt) !== null
  );
};

/**
 * Validates a consent grant for a delegated patient portal read.
 *
 * Checks, in order:
 *  1. Grant presence and structural validity (malformed input).
 *  2. Tenant isolation (grant tenant must match requesting tenant).
 *  3. Clinic isolation (grant clinic must match requesting clinic).
 *  4. Delegation relationship (a valid delegation must exist for the requester).
 *  5. Revocation status.
 *  6. Expiration status.
 *
 * Returns a structured result; never logs PHI or internal identifiers.
 */
export const validateDelegatedPortalConsent = (
  grant: ConsentGrant | null | undefined,
  context: DelegatedPortalReadContext,
): ConsentValidationResult => {
  if (grant === null || grant === undefined) {
    return { allowed: false, reason: ConsentDenialReason.MISSING_GRANT };
  }

  if (!isWellFormedGrant(grant)) {
    return { allowed: false, reason: ConsentDenialReason.MALFORMED_GRANT };
  }

  if (!isNonEmptyString(context?.tenantId) || !isNonEmptyString(context?.clinicId)) {
    return { allowed: false, reason: ConsentDenialReason.MALFORMED_GRANT };
  }

  // Tenant isolation: the grant must belong to the requesting tenant.
  if (grant.tenantId !== context.tenantId) {
    return { allowed: false, reason: ConsentDenialReason.TENANT_MISMATCH };
  }

  // Clinic isolation: the grant must belong to the requesting clinic.
  if (grant.clinicId !== context.clinicId) {
    return { allowed: false, reason: ConsentDenialReason.CLINIC_MISMATCH };
  }

  // Patient binding: the grant must be for the requested patient.
  if (grant.patientId !== context.patientId) {
    return { allowed: false, reason: ConsentDenialReason.MALFORMED_GRANT };
  }

  // Role boundary: a valid delegation relationship must exist for the requester.
  const hasDelegation =
    isNonEmptyString(grant.delegationId) &&
    isNonEmptyString(grant.delegatedToUserId) &&
    isNonEmptyString(context.requestingUserId) &&
    grant.delegatedToUserId === context.requestingUserId &&
    (context.delegationId === undefined ||
      context.delegationId === null ||
      grant.delegationId === context.delegationId);

  if (!hasDelegation) {
    return { allowed: false, reason: ConsentDenialReason.NO_DELEGATION };
  }

  // Revocation check.
  if (grant.status === 'revoked' || toValidDate(grant.revokedAt) !== null) {
    return { allowed: false, reason: ConsentDenialReason.REVOKED };
  }

  // Expiration check.
  const now = context.now ?? new Date();
  if (grant.status === 'expired') {
    return { allowed: false, reason: ConsentDenialReason.EXPIRED };
  }
  if (grant.expiresAt !== undefined && grant.expiresAt !== null) {
    const expiresAt = toValidDate(grant.expiresAt);
    if (expiresAt === null) {
      return { allowed: false, reason: ConsentDenialReason.MALFORMED_GRANT };
    }
    if (expiresAt.getTime() <= now.getTime()) {
      return { allowed: false, reason: ConsentDenialReason.EXPIRED };
    }
  }

  // Only an explicitly active grant is allowed.
  if (grant.status !== 'active') {
    return { allowed: false, reason: ConsentDenialReason.MALFORMED_GRANT };
  }

  return { allowed: true };
};

/**
 * Convenience guard that throws when consent validation fails.
 * Callers should map the structured reason to an appropriate HTTP response.
 */
export class ConsentValidationError extends Error {
  public readonly reason: ConsentDenialReason;

  constructor(reason: ConsentDenialReason) {
    super(`Delegated portal consent denied: ${reason}`);
    this.name = 'ConsentValidationError';
    this.reason = reason;
  }
}

export const assertDelegatedPortalConsent = (
  grant: ConsentGrant | null | undefined,
  context: DelegatedPortalReadContext,
): void => {
  const result = validateDelegatedPortalConsent(grant, context);
  if (!result.allowed) {
    throw new ConsentValidationError(result.reason ?? ConsentDenialReason.MALFORMED_GRANT);
  }
};

@Injectable()
export class ConsentService {
  validateDelegatedPortalAccess(
    grant: ConsentGrant | null | undefined,
    context: DelegatedPortalReadContext,
  ): ConsentValidationResult {
    return validateDelegatedPortalConsent(grant, context);
  }

  assertDelegatedPortalAccess(
    grant: ConsentGrant | null | undefined,
    context: DelegatedPortalReadContext,
  ): void {
    assertDelegatedPortalConsent(grant, context);
  }
}