import { Request, Response, NextFunction } from 'express';
import { validateAccessTokenClaims } from '../modules/auth/jwt-claim-validator';
import { isDenylisted, isInvalidatedForUser } from '../services/token-denylist.service';
import jwt from 'jsonwebtoken';
import { AppRole } from '../types/express';
import { ApiErrorCode } from '@health-watchers/types';
import { sendApiError } from '../utils/api-response';
import { prisma } from '../lib/prisma';
import { isMfaRequiredRole, isMfaGracePeriodExpired } from '../modules/auth/mfa-policy';

/**
 * authenticate — Express middleware that enforces full JWT claim validation.
 *
 * Validation order (matching jwt-claim-validator.ts):
 *   1. Bearer token present
 *   2. iss, aud, exp, jti claims — explicit per-claim check
 *   3. Signature verification
 *   4. Denylist / per-user invalidation check
 *
 * Closes #1037 — JWT Token Validation Enhancement
 */
export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    sendApiError(
      res,
      401,
      'Unauthorized',
      ApiErrorCode.UNAUTHORIZED,
      'Missing or invalid Authorization header',
      { requestId: req.requestId }
    );
    return;
  }

  const token = authHeader.slice(7);

  // Validate all JWT claims explicitly (iss, aud, exp, jti, signature)
  const result = validateAccessTokenClaims(token);
  if (!result.valid || !result.payload) {
    const messageMap: Record<string, string> = {
      MISSING_ISSUER: 'Token is missing issuer claim',
      INVALID_ISSUER: 'Token issuer is not trusted',
      MISSING_AUDIENCE: 'Token is missing audience claim',
      INVALID_AUDIENCE: 'Token audience is not accepted',
      MISSING_EXPIRY: 'Token does not have an expiry claim',
      TOKEN_EXPIRED: 'Token has expired',
      MISSING_JTI: 'Token is missing a unique identifier (jti)',
      INVALID_SIGNATURE: 'Token signature verification failed',
      MALFORMED_TOKEN: 'Token is malformed',
    };
    sendApiError(
      res,
      401,
      'Unauthorized',
      ApiErrorCode.INVALID_TOKEN,
      messageMap[result.error ?? ''] ?? 'Invalid token',
      { requestId: req.requestId }
    );
    return;
  }

  const payload = result.payload;

  // Denylist check — token-level (logout / compromised token)
  if (payload.jti) {
    if (await isDenylisted(payload.jti)) {
      sendApiError(res, 401, 'Unauthorized', ApiErrorCode.INVALID_TOKEN, 'Token has been revoked', {
        requestId: req.requestId,
      });
      return;
    }
  }

  // Per-user invalidation check (e.g. password change invalidates all prior tokens)
  const iat = payload.iat ?? (jwt.decode(token) as jwt.JwtPayload)?.iat ?? 0;
  if (payload.userId && (await isInvalidatedForUser(payload.userId as string, iat))) {
    sendApiError(
      res,
      401,
      'Unauthorized',
      ApiErrorCode.INVALID_TOKEN,
      'Token has been invalidated — please log in again',
      { requestId: req.requestId }
    );
    return;
  }

  const role = payload.role as AppRole;

  // MFA enforcement (#1669) — admin, doctor and nurse accounts must complete a
  // TOTP / backup-code challenge before the access token is accepted.
  if (isMfaRequiredRole(role)) {
    const user = await prisma.user.findUnique({
      where: { id: payload.userId as string },
      select: { mfaEnabled: true, mfaEnrolledAt: true },
    });

    if (!user) {
      sendApiError(res, 401, 'Unauthorized', ApiErrorCode.INVALID_TOKEN, 'User no longer exists', {
        requestId: req.requestId,
      });
      return;
    }

    if (!user.mfaEnabled) {
      // Newly enrolled users get a grace period to set up MFA.
      if (isMfaGracePeriodExpired(user.mfaEnrolledAt)) {
        sendApiError(
          res,
          403,
          'Forbidden',
          ApiErrorCode.MFA_REQUIRED,
          'Multi-factor authentication enrollment is required for this account',
          { requestId: req.requestId }
        );
        return;
      }
    } else if (payload.mfaVerified !== true) {
      // MFA is enabled but this token was not issued after a completed challenge.
      sendApiError(
        res,
        403,
        'Forbidden',
        ApiErrorCode.MFA_REQUIRED,
        'Multi-factor authentication verification required',
        { requestId: req.requestId }
      );
      return;
    }
  }

  req.user = {
    userId: payload.userId as string,
    role,
    clinicId: payload.clinicId as string,
    patientId: payload.patientId as string | undefined,
    isSuperAdmin: (payload.isSuperAdmin as boolean | undefined) ?? payload.role === 'SUPER_ADMIN',
  };
  req.tokenJti = payload.jti;
  return next();
}

export function requireRoles(...roles: AppRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      sendApiError(res, 403, 'Forbidden', ApiErrorCode.FORBIDDEN, 'Insufficient permissions', {
        requestId: req.requestId,
      });
      return;
    }
    return next();
  };
}

export interface CurrentUserAuthorization {
  userId: string;
  role: AppRole;
  clinicId: string;
  isSuperAdmin: boolean;
}

/**
 * Re-reads the authenticated user's current role and clinic membership from the
 * database, scoped to the request clinic. This must be called at the point of
 * authorization (not cached across the request) so that a role change or clinic
 * reassignment that happens while a request is in flight cannot authorize an
 * action the user is no longer permitted to perform.
 *
 * Returns `null` when the user no longer exists, has no active membership in the
 * request clinic, or the request clinic does not match the user's membership.
 */
export async function loadCurrentUserAuthorization(
  req: Request
): Promise<CurrentUserAuthorization | null> {
  const userId = req.user?.userId;
  const requestClinicId = req.user?.clinicId;
  if (!userId || !requestClinicId) {
    return null;
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      clinicId: true,
      isSuperAdmin: true,
      isActive: true,
    },
  });

  if (!user || user.isActive === false) {
    return null;
  }

  const isSuperAdmin = user.isSuperAdmin === true || user.role === 'SUPER_ADMIN';

  // Non-super-admins must still belong to the clinic the request was scoped to.
  if (!isSuperAdmin && user.clinicId !== requestClinicId) {
    return null;
  }

  return {
    userId: user.id,
    role: user.role as AppRole,
    clinicId: isSuperAdmin ? requestClinicId : (user.clinicId as string),
    isSuperAdmin,
  };
}
