import { Request, Response, NextFunction } from 'express';
import { AppRole } from '@api/types/express';
import { PERMISSIONS, Permission } from '@health-watchers/types';

export const Roles = {
  PATIENT: 'PATIENT' as AppRole,
  READ_ONLY: 'READ_ONLY' as AppRole,
  ASSISTANT: 'ASSISTANT' as AppRole,
  NURSE: 'NURSE' as AppRole,
  DOCTOR: 'DOCTOR' as AppRole,
  CLINIC_ADMIN: 'CLINIC_ADMIN' as AppRole,
  SUPER_ADMIN: 'SUPER_ADMIN' as AppRole,
  MEDICAL_DIRECTOR: 'MEDICAL_DIRECTOR' as AppRole,
};

/**
 * Resolves the effective role for an authorization decision.
 *
 * Routes that re-validate the caller's role/clinic state mid-request (e.g. the
 * prescription refill route) can attach the freshly loaded state to
 * `req.validatedAuth`. When present, that state takes precedence over the
 * `req.user` snapshot captured at authentication time, so a role downgrade or
 * clinic reassignment that happened during the active request is honored.
 */
export const resolveEffectiveRole = (req: Request): AppRole | undefined => {
  const validated = (req as Request & {
    validatedAuth?: { role?: AppRole; clinicId?: string | null };
  }).validatedAuth;

  if (validated && validated.role) {
    return validated.role;
  }

  return req.user?.role;
};

export const authorize = (allowedRoles: AppRole[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const effectiveRole = resolveEffectiveRole(req);

    if (!effectiveRole || !allowedRoles.includes(effectiveRole)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    return next();
  };
};

export const requirePermission = (permission: Permission) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const allowedRoles = PERMISSIONS[permission] as AppRole[];
    const effectiveRole = resolveEffectiveRole(req);

    if (!allowedRoles || !effectiveRole || !allowedRoles.includes(effectiveRole)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    return next();
  };
};

/**
 * Roles permitted to author (create/update/delete) CDS rules.
 * `admin` is represented by SUPER_ADMIN and CLINIC_ADMIN; `medical_director`
 * is represented by the MEDICAL_DIRECTOR role.
 */
export const CDS_RULE_AUTHOR_ROLES: AppRole[] = [
  Roles.SUPER_ADMIN,
  Roles.CLINIC_ADMIN,
  Roles.MEDICAL_DIRECTOR,
];

/**
 * Guard for CDS rule mutation routes. Only admins (SUPER_ADMIN / CLINIC_ADMIN)
 * and medical directors may create, update, or delete CDS rules.
 */
export const requireCdsRuleAuthor = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!CDS_RULE_AUTHOR_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  return next();
};