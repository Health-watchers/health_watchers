import { Request, Response, NextFunction } from 'express';
import logger from '../utils/logger';
import { resolveEffectiveRole } from '../modules/rbac/role-resolver';

export type UserRole = 'admin' | 'doctor' | 'staff' | 'patient' | 'clinic_manager' | 'medical_director';

const VALID_ROLES: ReadonlySet<string> = new Set<UserRole>([
  'admin',
  'doctor',
  'staff',
  'patient',
  'clinic_manager',
  'medical_director',
]);

export interface RoleRevalidationOptions {
  /**
   * Resolves the caller's *current* role from an authoritative source (e.g. the
   * database or token store). Used to detect role changes that occurred while a
   * request was in flight. Returning `null`/`undefined` means the caller could
   * not be resolved and the request must be denied.
   */
  resolveCurrentRole: (req: Request) => Promise<string | null | undefined> | string | null | undefined;
  /**
   * Optional hook invoked when a role change is detected. Intended for audit
   * logging; must not receive PHI.
   */
  onRoleChanged?: (info: { userId: string; previousRole: string; currentRole: string; path: string }) => void;
}

function normalizeRole(value: unknown): UserRole | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return VALID_ROLES.has(normalized) ? (normalized as UserRole) : null;
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      logger.warn({ path: req.path }, '[role-middleware] User not authenticated');
      res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
      return;
    }

    const userRole = resolveEffectiveRole(req.user) as UserRole;
    if (!allowedRoles.includes(userRole)) {
      logger.warn(
        { allowedRoles, path: req.path },
        '[role-middleware] User role not authorized'
      );
      res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
      return;
    }

    next();
  };
}

/**
 * Like `requireRole`, but additionally re-validates the caller's current role
 * against an authoritative source before allowing the request through. This
 * guards against privilege changes (e.g. a provider demoted to `patient`)
 * occurring while a request is in flight.
 *
 * Existing role checks are preserved: the role attached to the request must be
 * allowed *and* the freshly resolved role must be allowed and match the
 * request's role. Any malformed or unresolvable role is denied.
 */
export function requireRoleWithRevalidation(
  allowedRoles: UserRole[],
  options: RoleRevalidationOptions
) {
  if (!Array.isArray(allowedRoles) || allowedRoles.length === 0) {
    throw new Error('[role-middleware] requireRoleWithRevalidation requires at least one allowed role');
  }
  if (!options || typeof options.resolveCurrentRole !== 'function') {
    throw new Error('[role-middleware] requireRoleWithRevalidation requires a resolveCurrentRole function');
  }

  const allowed = new Set<UserRole>(allowedRoles);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      logger.warn({ path: req.path }, '[role-middleware] User not authenticated');
      res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' });
      return;
    }

    const requestRole = normalizeRole(req.user.role ?? 'patient');
    if (!requestRole) {
      logger.warn(
        { userId: req.user.userId, path: req.path },
        '[role-middleware] Malformed role on request user'
      );
      res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
      return;
    }

    if (!allowed.has(requestRole)) {
      logger.warn(
        { userId: req.user.userId, userRole: requestRole, allowedRoles, path: req.path },
        '[role-middleware] User role not authorized'
      );
      res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
      return;
    }

    let resolvedRaw: unknown;
    try {
      resolvedRaw = await options.resolveCurrentRole(req);
    } catch (err) {
      logger.error(
        { userId: req.user.userId, path: req.path, err: err instanceof Error ? err.message : 'unknown' },
        '[role-middleware] Failed to resolve current role'
      );
      res.status(503).json({ error: 'Service Unavailable', message: 'Unable to verify authorization' });
      return;
    }

    const currentRole = normalizeRole(resolvedRaw);
    if (!currentRole) {
      logger.warn(
        { userId: req.user.userId, path: req.path },
        '[role-middleware] Current role could not be resolved or is malformed'
      );
      res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
      return;
    }

    if (currentRole !== requestRole) {
      logger.warn(
        { userId: req.user.userId, previousRole: requestRole, currentRole, path: req.path },
        '[role-middleware] Role changed during active request'
      );
      if (typeof options.onRoleChanged === 'function') {
        try {
          options.onRoleChanged({
            userId: req.user.userId,
            previousRole: requestRole,
            currentRole,
            path: req.path,
          });
        } catch {
          // Audit hook failures must not alter the authorization decision.
        }
      }
      res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
      return;
    }

    if (!allowed.has(currentRole)) {
      logger.warn(
        { userId: req.user.userId, userRole: currentRole, allowedRoles, path: req.path },
        '[role-middleware] Current role not authorized'
      );
      res.status(403).json({ error: 'Forbidden', message: 'Insufficient permissions' });
      return;
    }

    next();
  };
}