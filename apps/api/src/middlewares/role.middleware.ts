import { Request, Response, NextFunction } from 'express';
import logger from '../utils/logger';
import { resolveEffectiveRole } from '../modules/rbac/role-resolver';

export type UserRole = 'admin' | 'doctor' | 'staff' | 'patient' | 'clinic_manager' | 'medical_director';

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