import { Request } from 'express';
import { Types } from 'mongoose';
import { AuditAction, AuditLogModel } from './audit.model';
import logger from '../../utils/logger';
import { extractRequestId } from '../../utils/request-id';
import { correlationFields } from '../../utils/correlation';

interface AuditLogParams {
  action: AuditAction;
  resourceType?: string;
  resourceId?: string;
  userId?: string | Types.ObjectId;
  clinicId?: string | Types.ObjectId;
  outcome?: 'SUCCESS' | 'FAILURE';
  metadata?: Record<string, unknown>;
  emergencyAccess?: boolean;
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Create an immutable audit log entry
 * @param params - Audit log parameters
 * @param req - Express request object (optional, for IP and user agent)
 */
export async function auditLog(params: AuditLogParams, req?: Request): Promise<void> {
  try {
    const ipAddress = req
      ? (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        (req.headers['x-real-ip'] as string) ||
        req.socket.remoteAddress
      : undefined;

    const userAgent = req?.headers['user-agent'];
    const requestId = req ? extractRequestId(req) : undefined;
    // Break-the-glass (#1493): tag everything done under an emergency access grant
    const emergencyGrantId = req?.emergencyAccess?.grantId;
    const emergencyAccess = params.emergencyAccess || Boolean(emergencyGrantId);
    const metadata = emergencyGrantId
      ? { ...params.metadata, emergencyAccessGrantId: emergencyGrantId }
      : params.metadata;

    const created = await AuditLogModel.create({
      userId: params.userId ? new Types.ObjectId(params.userId) : undefined,
      clinicId: params.clinicId ? new Types.ObjectId(params.clinicId) : undefined,
      action: params.action,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      ipAddress,
      userAgent,
      requestId,
      outcome: params.outcome || 'SUCCESS',
      metadata,
      ...(emergencyAccess ? { emergencyAccess: true } : {}),
      timestamp: new Date(),
    });

    // #2151: emit an application-log line carrying the audit id next to the
    // request/trace ids so Grafana can pivot audit entry <-> logs <-> trace.
    // Identifiers only: no userId, resourceId or metadata (PHI-safe).
    const auditId = (created as { _id?: unknown } | undefined)?._id;
    if (auditId) {
      logger.info(
        {
          ...correlationFields({ auditId: String(auditId), requestId: requestId || undefined }),
          action: params.action,
          outcome: params.outcome || 'SUCCESS',
        },
        'audit event recorded'
      );
    }
  } catch (error) {
    // Log the error but don't throw - audit logging should not break the main flow
    logger.error({ err: error }, 'Failed to create audit log');
  }
}

export const AuditService = { log: auditLog };
