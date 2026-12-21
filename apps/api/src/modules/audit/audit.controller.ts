import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { AuditLogModel } from './audit.model';
import { auditLog } from './audit.service';
import { verifyChain } from './audit-chain.service';
import { GLOBAL_CHAIN_ID } from './audit-chain.plugin';
import {
  AuditArchiveManifestModel,
  JURISDICTION_MIN_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  ObjectLockMode,
  RetentionJurisdiction,
} from './audit-retention.model';
import {
  getRetentionPolicy,
  listLegalHolds,
  placeLegalHold,
  releaseLegalHold,
  resolveRetentionDays,
  setRetentionPolicy,
  verifyArchiveById,
} from './audit-archival.service';
import { authenticate } from '../../middlewares/auth.middleware';
import logger from '../../utils/logger';

const router = Router();

/**
 * @swagger
 * /audit-logs:
 *   get:
 *     summary: Retrieve audit logs with filtering, full-text search, and cursor pagination (SUPER_ADMIN only)
 *     tags: [Audit]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 50 }
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *         description: Opaque cursor for cursor-based pagination (overrides page)
 *       - in: query
 *         name: q
 *         schema: { type: string }
 *         description: Full-text search across action and metadata fields
 *       - in: query
 *         name: userId
 *         schema: { type: string }
 *       - in: query
 *         name: clinicId
 *         schema: { type: string }
 *       - in: query
 *         name: action
 *         schema: { type: string }
 *       - in: query
 *         name: resourceType
 *         schema: { type: string }
 *       - in: query
 *         name: resourceId
 *         schema: { type: string }
 *       - in: query
 *         name: outcome
 *         schema: { type: string, enum: [SUCCESS, FAILURE] }
 *       - in: query
 *         name: ipAddress
 *         schema: { type: string }
 *       - in: query
 *         name: dateFrom
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: dateTo
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *     responses:
 *       200:
 *         description: Audit logs retrieved successfully
 *       403:
 *         description: Forbidden
 */
const AUDIT_VIEWER_ROLES = ['SUPER_ADMIN', 'CLINIC_ADMIN'];

/**
 * Builds the Mongo filter shared by the list and export endpoints.
 * CLINIC_ADMIN is always scoped to their own clinic; SUPER_ADMIN may pass clinicId.
 */
function buildAuditFilter(req: Request): Record<string, unknown> {
  const filter: Record<string, unknown> = {};

  if (req.user!.role === 'CLINIC_ADMIN') {
    filter.clinicId = new Types.ObjectId(String(req.user!.clinicId));
  } else if (req.query.clinicId) {
    filter.clinicId = new Types.ObjectId(req.query.clinicId as string);
  }

  if (req.query.userId) filter.userId = new Types.ObjectId(req.query.userId as string);
  if (req.query.action) filter.action = String(req.query.action);
  if (req.query.resourceType) filter.resourceType = String(req.query.resourceType);
  if (req.query.resourceId) filter.resourceId = String(req.query.resourceId);
  if (req.query.outcome) filter.outcome = String(req.query.outcome);
  if (req.query.ipAddress) filter.ipAddress = String(req.query.ipAddress);

  if (req.query.dateFrom || req.query.dateTo) {
    const range: Record<string, Date> = {};
    if (req.query.dateFrom) range.$gte = new Date(req.query.dateFrom as string);
    if (req.query.dateTo) range.$lte = new Date(req.query.dateTo as string);
    filter.timestamp = range;
  }

  return filter;
}

router.get('/', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 50));
  const sortDir = req.query.sort === 'asc' ? 1 : -1;

  let filter: Record<string, unknown>;
  try {
    filter = buildAuditFilter(req);
  } catch {
    return res.status(400).json({ error: 'BadRequest', message: 'Invalid filter value' });
  }

  // Full-text search (requires text index on action + metadata)
  if (req.query.q) {
    const searchTerm = String(req.query.q).slice(0, 200);
    filter.$text = { $search: searchTerm };
  }
  // Cursor-based pagination: cursor encodes the last seen timestamp + _id
  if (req.query.cursor) {
    try {
      const { ts, id } = JSON.parse(Buffer.from(req.query.cursor as string, 'base64').toString());
      // Whitelist the operator — never derive it from user input
      const op: '$lt' | '$gt' = sortDir === -1 ? '$lt' : '$gt';
      const cursorTs = new Date(ts);
      const cursorId = new Types.ObjectId(String(id));
      if (op === '$lt') {
        filter.$or = [
          { timestamp: { $lt: cursorTs } },
          { timestamp: cursorTs, _id: { $lt: cursorId } },
        ];
      } else {
        filter.$or = [
          { timestamp: { $gt: cursorTs } },
          { timestamp: cursorTs, _id: { $gt: cursorId } },
        ];
      }
    } catch {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid cursor' });
    }
  }

  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const skip = req.query.cursor ? 0 : (page - 1) * limit;

    const [logs, total] = await Promise.all([
      AuditLogModel.find(filter)
        .sort({ timestamp: sortDir, _id: sortDir })
        .skip(skip)
        .limit(limit)
        .populate('userId', 'fullName email')
        .populate('clinicId', 'name')
        .lean(),
      AuditLogModel.countDocuments(filter),
    ]);

    // Build next cursor from last item
    let nextCursor: string | null = null;
    if (logs.length === limit) {
      const last = logs[logs.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({ ts: (last as any).timestamp, id: String((last as any)._id) })
      ).toString('base64');
    }

    return res.json({
      status: 'success',
      data: {
        logs,
        pagination: {
          page: req.query.cursor ? null : page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          nextCursor,
        },
      },
    });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching audit logs');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to retrieve audit logs' });
  }
});

/**
 * @swagger
 * /audit-logs/summary:
 *   get:
 *     summary: Action counts by type (SUPER_ADMIN only)
 *     tags: [Audit]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: dateFrom
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: dateTo
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: clinicId
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Summary of action counts
 */
router.get('/summary', authenticate, async (req: Request, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Forbidden', message: 'SUPER_ADMIN role required' });
  }

  const match: Record<string, unknown> = {};
  if (req.query.clinicId) match.clinicId = new Types.ObjectId(req.query.clinicId as string);
  if (req.query.dateFrom || req.query.dateTo) {
    const range: Record<string, Date> = {};
    if (req.query.dateFrom) range.$gte = new Date(req.query.dateFrom as string);
    if (req.query.dateTo) range.$lte = new Date(req.query.dateTo as string);
    match.timestamp = range;
  }

  try {
    const summary = await AuditLogModel.aggregate([
      { $match: match },
      { $group: { _id: '$action', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]);

    return res.json({
      status: 'success',
      data: summary.map((s) => ({ action: s._id, count: s.count })),
    });
  } catch (error) {
    logger.error({ err: error }, 'Error fetching audit summary');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to retrieve audit summary' });
  }
});

/**
 * @swagger
 * /audit-logs/export:
 *   get:
 *     summary: Export audit logs as CSV (SUPER_ADMIN only)
 *     tags: [Audit]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: dateFrom
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: dateTo
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: action
 *         schema: { type: string }
 *       - in: query
 *         name: userId
 *         schema: { type: string }
 *       - in: query
 *         name: outcome
 *         schema: { type: string, enum: [SUCCESS, FAILURE] }
 *     responses:
 *       200:
 *         description: CSV file
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 */
router.get('/export', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  let filter: Record<string, unknown>;
  try {
    filter = buildAuditFilter(req);
  } catch {
    return res.status(400).json({ error: 'BadRequest', message: 'Invalid filter value' });
  }

  try {
    // Cap export at 10 000 rows to prevent memory exhaustion
    const logs = await AuditLogModel.find(filter).sort({ timestamp: -1 }).limit(10_000).lean();

    const escape = (v: unknown): string => {
      const s = v == null ? '' : String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n')
        ? `"${s.replace(/"/g, '""')}"`
        : s;
    };

    const header =
      'timestamp,action,outcome,userId,clinicId,resourceType,resourceId,ipAddress,userAgent,requestId';
    const rows = logs.map((l) =>
      [
        l.timestamp?.toISOString() ?? '',
        l.action,
        l.outcome,
        l.userId ?? '',
        l.clinicId ?? '',
        l.resourceType ?? '',
        l.resourceId ?? '',
        l.ipAddress ?? '',
        l.userAgent ?? '',
        l.requestId ?? '',
      ]
        .map(escape)
        .join(',')
    );

    const csv = [header, ...rows].join('\n');
    const filename = `audit-logs-${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(csv);
  } catch (error) {
    logger.error({ err: error }, 'Error exporting audit logs');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to export audit logs' });
  }
});

// PHI access actions per HIPAA §164.312(b) audit controls
const PHI_ACTIONS = [
  'PATIENT_VIEW',
  'PATIENT_CREATE',
  'PATIENT_UPDATE',
  'PATIENT_DELETE',
  'ENCOUNTER_VIEW',
  'ENCOUNTER_CREATE',
  'ENCOUNTER_UPDATE',
  'PATIENT_PHOTO_UPLOAD',
  'PATIENT_PHOTO_ACCESS',
  'PATIENT_PHOTO_DELETE',
  'EXPORT_PATIENT_DATA',
  'DATA_EXPORT_REQUEST',
  'DATA_EXPORT_FULFILLED',
] as const;

/**
 * @swagger
 * /audit-logs/hipaa-report:
 *   get:
 *     summary: HIPAA PHI access report — all PHI-touching actions grouped by user (SUPER_ADMIN only)
 *     tags: [Audit]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: dateFrom
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: dateTo
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: clinicId
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: HIPAA PHI access report
 */
router.get('/hipaa-report', authenticate, async (req: Request, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Forbidden', message: 'SUPER_ADMIN role required' });
  }

  const match: Record<string, unknown> = { action: { $in: PHI_ACTIONS } };
  if (req.query.clinicId) match.clinicId = new Types.ObjectId(req.query.clinicId as string);
  if (req.query.dateFrom || req.query.dateTo) {
    const range: Record<string, Date> = {};
    if (req.query.dateFrom) range.$gte = new Date(req.query.dateFrom as string);
    if (req.query.dateTo) range.$lte = new Date(req.query.dateTo as string);
    match.timestamp = range;
  }

  try {
    const [byUser, byAction, totals] = await Promise.all([
      AuditLogModel.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$userId',
            accessCount: { $sum: 1 },
            actions: { $addToSet: '$action' },
            lastAccess: { $max: '$timestamp' },
          },
        },
        { $sort: { accessCount: -1 } },
        { $limit: 100 },
      ]),
      AuditLogModel.aggregate([
        { $match: match },
        { $group: { _id: '$action', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      AuditLogModel.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            failures: { $sum: { $cond: [{ $eq: ['$outcome', 'FAILURE'] }, 1, 0] } },
          },
        },
      ]),
    ]);

    return res.json({
      status: 'success',
      data: {
        summary: totals[0] ?? { total: 0, failures: 0 },
        byAction: byAction.map((r) => ({ action: r._id, count: r.count })),
        byUser: byUser.map((r) => ({
          userId: r._id,
          accessCount: r.accessCount,
          actions: r.actions,
          lastAccess: r.lastAccess,
        })),
      },
    });
  } catch (error) {
    logger.error({ err: error }, 'Error generating HIPAA PHI report');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to generate HIPAA report' });
  }
});

/**
 * @swagger
 * /audit/verify:
 *   get:
 *     summary: Verify the audit log hash chain for a time range (#1494)
 *     description: >
 *       Recomputes every entry hash in the clinic's audit chain between `from` and `to`
 *       and reports modified, deleted or re-ordered entries. CLINIC_ADMIN is scoped to
 *       their own clinic; SUPER_ADMIN may pass any `clinicId` (or `global`).
 *     tags: [Audit]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: clinicId
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Verification result (`valid: false` lists each break)
 *       400:
 *         description: Invalid date range or clinicId
 *       403:
 *         description: Forbidden
 */
router.get('/verify', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  let chainId = String(req.user.clinicId);
  if (req.user.role === 'SUPER_ADMIN' && req.query.clinicId) {
    chainId = String(req.query.clinicId);
    if (chainId !== GLOBAL_CHAIN_ID && !Types.ObjectId.isValid(chainId)) {
      return res.status(400).json({ error: 'BadRequest', message: 'Invalid clinicId' });
    }
  }

  const from = req.query.from ? new Date(String(req.query.from)) : undefined;
  const to = req.query.to ? new Date(String(req.query.to)) : undefined;
  if ((from && isNaN(from.getTime())) || (to && isNaN(to.getTime())) || (from && to && from > to)) {
    return res.status(400).json({ error: 'BadRequest', message: 'Invalid date range' });
  }

  try {
    const result = await verifyChain(chainId, { from, to });
    return res.json({ status: 'success', data: result });
  } catch (error) {
    logger.error({ err: error, chainId }, 'Error verifying audit chain');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to verify audit chain' });
  }
});

// ── Retention Policy, Legal Holds & Archive Verification (#1858) ──────────────

function resolveScopedClinicId(req: Request, bodyClinicId?: unknown): string | null {
  if (!req.user) return null;
  if (req.user.role === 'CLINIC_ADMIN') {
    return String(req.user.clinicId);
  }
  const requested = bodyClinicId ?? req.query.clinicId ?? req.user.clinicId;
  if (!requested || !Types.ObjectId.isValid(String(requested))) {
    return null;
  }
  return String(requested);
}

router.get('/retention', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const clinicId = resolveScopedClinicId(req);
  if (!clinicId) {
    return res.status(400).json({ error: 'BadRequest', message: 'Valid clinicId is required' });
  }

  try {
    const policy = await getRetentionPolicy(clinicId);
    return res.json({
      status: 'success',
      data: {
        clinicId,
        jurisdiction: policy?.jurisdiction ?? 'US_FEDERAL',
        retentionDays: resolveRetentionDays(policy),
        minimumRetentionDays: MIN_RETENTION_DAYS,
        objectLockMode: policy?.objectLockMode ?? 'COMPLIANCE',
        archiveRetentionDays: policy?.archiveRetentionDays ?? 7 * 365,
        jurisdictionMinimums: JURISDICTION_MIN_RETENTION_DAYS,
      },
    });
  } catch (error) {
    logger.error({ err: error, clinicId }, 'Error retrieving audit retention policy');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to retrieve retention policy' });
  }
});

router.put('/retention', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const clinicId = resolveScopedClinicId(req, body.clinicId);
  if (!clinicId) {
    return res.status(400).json({ error: 'BadRequest', message: 'Valid clinicId is required' });
  }

  const jurisdiction = String(body.jurisdiction ?? 'US_FEDERAL') as RetentionJurisdiction;
  if (!(jurisdiction in JURISDICTION_MIN_RETENTION_DAYS)) {
    return res.status(400).json({ error: 'BadRequest', message: 'Unsupported jurisdiction' });
  }

  const retentionDays = Number(body.retentionDays);
  const objectLockMode = (body.objectLockMode ?? 'COMPLIANCE') as ObjectLockMode;
  if (objectLockMode !== 'COMPLIANCE' && objectLockMode !== 'GOVERNANCE') {
    return res
      .status(400)
      .json({ error: 'BadRequest', message: 'objectLockMode must be COMPLIANCE or GOVERNANCE' });
  }

  const archiveRetentionDays =
    body.archiveRetentionDays !== undefined ? Number(body.archiveRetentionDays) : undefined;

  try {
    const updated = await setRetentionPolicy({
      clinicId,
      jurisdiction,
      retentionDays,
      objectLockMode,
      archiveRetentionDays,
      updatedBy: req.user.userId,
    });

    await auditLog(
      {
        action: 'AUDIT_RETENTION_POLICY_UPDATED',
        resourceType: 'AuditRetentionPolicy',
        resourceId: clinicId,
        userId: req.user.userId,
        clinicId,
        metadata: {
          jurisdiction: updated.jurisdiction,
          retentionDays: updated.retentionDays,
          objectLockMode: updated.objectLockMode,
        },
      },
      req
    );

    return res.json({ status: 'success', data: updated });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update retention policy';
    return res.status(400).json({ error: 'BadRequest', message });
  }
});

router.get('/legal-holds', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const clinicId =
    req.user.role === 'CLINIC_ADMIN'
      ? String(req.user.clinicId)
      : req.query.clinicId
        ? String(req.query.clinicId)
        : undefined;

  if (clinicId && !Types.ObjectId.isValid(clinicId)) {
    return res.status(400).json({ error: 'BadRequest', message: 'Invalid clinicId' });
  }

  try {
    const holds = await listLegalHolds({
      clinicId,
      activeOnly: req.query.activeOnly === 'true',
    });
    return res.json({ status: 'success', data: holds });
  } catch (error) {
    logger.error({ err: error }, 'Error listing legal holds');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to list legal holds' });
  }
});

router.post('/legal-holds', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const clinicId = resolveScopedClinicId(req, body.clinicId);
  if (!clinicId) {
    return res.status(400).json({ error: 'BadRequest', message: 'Valid clinicId is required' });
  }

  const scope = body.scope === 'PATIENT' ? 'PATIENT' : body.scope === 'CLINIC' ? 'CLINIC' : null;
  if (!scope) {
    return res
      .status(400)
      .json({ error: 'BadRequest', message: 'scope must be CLINIC or PATIENT' });
  }

  try {
    const hold = await placeLegalHold({
      scope,
      clinicId,
      patientId: body.patientId !== undefined ? String(body.patientId) : undefined,
      reason: String(body.reason ?? ''),
      caseReference: body.caseReference !== undefined ? String(body.caseReference) : undefined,
      placedBy: req.user.userId,
    });

    await auditLog(
      {
        action: 'AUDIT_LEGAL_HOLD_SET',
        resourceType: 'AuditLegalHold',
        resourceId: String(hold._id),
        userId: req.user.userId,
        clinicId,
        metadata: { scope, ...(hold.caseReference ? { caseReference: hold.caseReference } : {}) },
      },
      req
    );

    return res.status(201).json({ status: 'success', data: hold });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to place legal hold';
    return res.status(400).json({ error: 'BadRequest', message });
  }
});

router.post('/legal-holds/:id/release', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const holdId = String(req.params.id ?? '');
  if (!Types.ObjectId.isValid(holdId)) {
    return res.status(400).json({ error: 'BadRequest', message: 'Invalid legal hold id' });
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const clinicScope = req.user.role === 'CLINIC_ADMIN' ? String(req.user.clinicId) : undefined;

  try {
    const released = await releaseLegalHold({
      holdId,
      clinicId: clinicScope,
      releasedBy: req.user.userId,
      releaseReason: String(body.releaseReason ?? ''),
    });

    if (!released) {
      return res.status(404).json({ error: 'NotFound', message: 'Active legal hold not found' });
    }

    await auditLog(
      {
        action: 'AUDIT_LEGAL_HOLD_RELEASED',
        resourceType: 'AuditLegalHold',
        resourceId: String(released._id),
        userId: req.user.userId,
        clinicId: String(released.clinicId),
        metadata: { scope: released.scope },
      },
      req
    );

    return res.json({ status: 'success', data: released });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to release legal hold';
    return res.status(400).json({ error: 'BadRequest', message });
  }
});

router.get('/archives', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const filter: Record<string, unknown> = {};
  if (req.user.role === 'CLINIC_ADMIN') {
    filter.clinicId = String(req.user.clinicId);
  } else if (req.query.clinicId) {
    filter.clinicId = String(req.query.clinicId);
  }

  try {
    const archives = await AuditArchiveManifestModel.find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return res.json({ status: 'success', data: archives });
  } catch (error) {
    logger.error({ err: error }, 'Error listing audit archives');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to list audit archives' });
  }
});

router.post('/archives/:archiveId/verify', authenticate, async (req: Request, res: Response) => {
  if (!req.user || !AUDIT_VIEWER_ROLES.includes(req.user.role)) {
    return res
      .status(403)
      .json({ error: 'Forbidden', message: 'SUPER_ADMIN or CLINIC_ADMIN role required' });
  }

  const archiveId = String(req.params.archiveId ?? '');
  try {
    const manifest = await AuditArchiveManifestModel.findOne({ archiveId }).lean<{
      clinicId: string;
    } | null>();
    if (!manifest) {
      return res.status(404).json({ error: 'NotFound', message: 'Archive not found' });
    }
    if (
      req.user.role === 'CLINIC_ADMIN' &&
      manifest.clinicId !== String(req.user.clinicId)
    ) {
      return res
        .status(403)
        .json({ error: 'Forbidden', message: 'Cannot verify archives belonging to another clinic' });
    }

    const result = await verifyArchiveById(archiveId);
    if (!result) {
      return res.status(404).json({ error: 'NotFound', message: 'Archive not found' });
    }

    await auditLog(
      {
        action: 'AUDIT_ARCHIVE_VERIFIED',
        resourceType: 'AuditArchiveManifest',
        resourceId: archiveId,
        userId: req.user.userId,
        clinicId: Types.ObjectId.isValid(manifest.clinicId) ? manifest.clinicId : undefined,
        outcome: result.valid ? 'SUCCESS' : 'FAILURE',
        metadata: { valid: result.valid },
      },
      req
    );

    return res.json({ status: 'success', data: result });
  } catch (error) {
    logger.error({ err: error, archiveId }, 'Error verifying audit archive');
    return res
      .status(500)
      .json({ error: 'InternalServerError', message: 'Failed to verify audit archive' });
  }
});

export const auditRoutes = router;
