import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { PatientModel } from './models/patient.model';
import { PatientCounterModel } from './models/patient-counter.model';
import { toPatientResponse } from './patients.transformer';
import { UserModel } from '../auth/models/user.model';
import { PortalMessageModel } from '../portal/models/portal-message.model';
import { portalMessageCreateSchema } from '../portal/portal.validation';
import { sendMail } from '@api/lib/email.service';
import { asyncHandler } from '../../utils/asyncHandler';
import { paginate, parsePagination } from '../../utils/paginate';
import { textSearch } from '../../utils/text-search';
import {
  afterCursorFilter,
  afterPatientSearchCursorFilter,
  combineFilters,
  decodeCursor,
  decodePatientSearchCursor,
  encodeCursor,
  encodePatientSearchCursor,
  InvalidCursorError,
  LAST_NAME_ASC,
  NEWEST_FIRST,
} from './patient-cursor';
import { emitToClinic, emitToUser } from '@api/realtime/socket';
import { authenticate, requireRoles } from '@api/middlewares/auth.middleware';
import { validateRequest } from '@api/middlewares/validate.middleware';
import { isValidObjectId } from '@api/middlewares/common.middleware';
import { checkSubscriptionLimit } from '@api/middlewares/subscription.middleware';
import { PaymentRecordModel } from '../payments/models/payment-record.model';
import { toPaymentResponse } from '../payments/payments.transformer';
import { EncounterModel } from '../encounters/encounter.model';
import { toEncounterResponse } from '../encounters/encounters.transformer';
import { LabResultModel } from '../lab-results/lab-result.model';
import {
  createPatientSchema,
  updatePatientSchema,
  patientQuerySchema,
  patientSearchQuerySchema,
} from './patients.validation';
import { DuplicateDetectionService } from './duplicate-detection.service';
import { DuplicateController } from './duplicate.controller';
import { patientsCreatedTotal } from '../../services/metrics.service';
import { auditLog } from '../audit/audit.service';
import { findActiveGrant } from '../emergency-access/emergency-access.service';
import { withSpan } from '@api/utils/tracer';
import { cache } from '@api/services/cache.service';
import { cacheResponse } from '@api/middlewares/cache.middleware';
import { incrementUsage } from '../subscriptions/usage.service';
import { communicationsRouter } from '../communications/communications.controller';
import { allergiesRouter } from './allergies.routes';
import { insuranceRouter } from './insurance.routes';
import { emergencyContactsRouter } from './emergency-contacts.routes';
import { patientImportRouter } from './import.routes';
import { patientHealthScoreRouter } from './health-score.routes';
import { patientRiskRouter } from './risk.routes';
import { patientSubResourcesRouter } from './sub-resources.routes';

const router = Router();
// ObjectId validation is provided by @api/middlewares/common.middleware (issue #929)

router.use(authenticate);

const WRITE_ROLES = requireRoles('DOCTOR', 'CLINIC_ADMIN', 'SUPER_ADMIN');
const ADMIN_ROLES = requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN');
const requireStaff = requireRoles('DOCTOR', 'CLINIC_ADMIN', 'SUPER_ADMIN', 'NURSE');

const ALLOWED_PATCH_FIELDS = new Set([
  'firstName',
  'lastName',
  'dateOfBirth',
  'sex',
  'contactNumber',
  'address',
]);

async function nextSystemId(clinicId: string): Promise<string> {
  const counter = await PatientCounterModel.findOneAndUpdate(
    { _id: clinicId },
    { $inc: { value: 1 } },
    { new: true, upsert: true }
  );
  const short = clinicId.slice(-6).toUpperCase();
  const padded = String(counter!.value).padStart(6, '0');
  return `HW-${short}-${padded}`;
}

/**
 * GET /patients?page=1&limit=20&clinicId=&q=<search>
 *
 * Full-text search (#1604):
 * When `q` is supplied, patients are matched against the compound text index on
 * `name`, `phone`, and `nationalId` (see PatientModel). Results are always scoped to the
 * caller's clinic and to active patients, and are ranked by MongoDB `textScore`
 * (descending) with a `score` field attached to each result.
 *
 * Search behaviour & limitations:
 * - Word-prefix matching only: a term matches whole words or word prefixes (e.g. "joh"
 *   matches "John"), but not arbitrary substrings in the middle of a word.
 * - No fuzzy matching: typos and misspellings will not match.
 * - Stop-word handling: MongoDB's default text analyzer ignores language stop words
 *   (e.g. "the", "and") and applies basic stemming, so very common words may not narrow
 *   results as expected.
 * - Multi-word queries are treated as a space-separated OR of terms by default; results
 *   are ranked by how many terms match and their relevance.
 * - Empty results are returned as a normal `200` with an empty `data` array.
 *
 * When `q` is absent, the endpoint falls back to the standard paginated list behaviour
 * (cached, sorted by `createdAt` descending).
 */
router.get(
  '/',
  validateRequest({ query: patientQuerySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const rawCursor =
      typeof req.query.cursor === 'string' && req.query.cursor.trim().length > 0
        ? req.query.cursor.trim()
        : undefined;
    const hasExplicitOffset = req.query.page !== undefined || req.query.offset !== undefined;

    if (rawCursor && hasExplicitOffset) {
      return res.status(400).json({
        error: 'ValidationError',
        message: 'Cannot combine cursor with page or offset pagination parameters',
      });
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const activeParam = req.query.active;
    const isActive =
      typeof activeParam === 'boolean'
        ? activeParam
        : activeParam === undefined
          ? true
          : activeParam !== 'false';

    const filter: Record<string, any> = { isActive };
    // Only SUPER_ADMIN may cross clinic boundaries; everyone else is scoped to their own clinic
    // regardless of what the query param says (cross-clinic PHI access — see PENTEST_FINDINGS FIND-004).
    filter.clinicId =
      req.user!.role === 'SUPER_ADMIN' && req.query.clinicId
        ? req.query.clinicId
        : req.user!.clinicId;

    if (typeof req.query.sex === 'string' && req.query.sex) {
      filter.sex = req.query.sex;
    }
    if (typeof req.query.riskLevel === 'string' && req.query.riskLevel) {
      filter.riskLevel = req.query.riskLevel;
    }

    // #1604 — Full-text search path: when `q` is present, use the text index and rank by score.
    const q = String(req.query.q ?? '')
      .trim()
      .slice(0, 100);
    if (q) {
      if (rawCursor) {
        return res.status(400).json({
          error: 'BadRequest',
          message: 'Cursor pagination is not supported with full-text search q',
        });
      }
      const result = await textSearch(PatientModel, q, filter, page, limit);
      return res.json({
        status: 'success',
        data: result.data.map((doc: any) => ({
          ...toPatientResponse(doc),
          score: doc.score,
        })),
        meta: result.meta,
      });
    }

    // #1069 — Selective field projection: only the fields needed for the list view
    const listProjection: Record<string, 1> = {
      systemId: 1,
      firstName: 1,
      lastName: 1,
      searchName: 1,
      dateOfBirth: 1,
      sex: 1,
      contactNumber: 1,
      clinicId: 1,
      isActive: 1,
      riskLevel: 1,
      riskScore: 1,
      createdAt: 1,
    };

    // Keyset cursor pagination path (never mixes offset skip with cursor filtering)
    if (rawCursor) {
      let position;
      try {
        position = decodeCursor(rawCursor);
      } catch (err) {
        if (err instanceof InvalidCursorError) {
          return res.status(400).json({ error: 'InvalidCursor', message: err.message });
        }
        throw err;
      }

      const cursorQuery = combineFilters(filter, afterCursorFilter(position));
      const docs = (await PatientModel.find(cursorQuery)
        .select(listProjection)
        .sort(NEWEST_FIRST)
        .limit(limit + 1)
        .hint('patients_clinicId_isActive_createdAt_id')
        .lean()) as Array<Record<string, any>>;

      const hasMore = docs.length > limit;
      const pageDocs = hasMore ? docs.slice(0, limit) : docs;
      const last = pageDocs[pageDocs.length - 1];
      const nextCursor =
        hasMore && last && last._id && last.createdAt
          ? encodeCursor({ createdAt: new Date(last.createdAt), id: String(last._id) })
          : null;

      return res.json({
        status: 'success',
        data: pageDocs.map(toPatientResponse),
        pagination: {
          limit,
          count: pageDocs.length,
          hasNext: hasMore,
          hasMore,
          nextCursor,
        },
      });
    }

    const isDefaultUnfilteredList =
      !filter.sex && !filter.riskLevel && activeParam === undefined;

    if (isDefaultUnfilteredList) {
      // #1069 — Cache patient list by clinicId + page + limit (TTL: 60 s)
      const cacheKey = `patients:list:${filter.clinicId}:page=${page}:limit=${limit}`;
      const cached = await cache.get<{ data: unknown[]; pagination: unknown }>(cacheKey);
      if (cached !== null) {
        return res.json({ status: 'success', ...cached });
      }

      // #1069 — Force the compound index that covers clinicId + isActive for this list query
      const result = await paginate(
        PatientModel,
        filter,
        page,
        limit,
        { createdAt: -1 },
        {
          projection: listProjection,
          hint: 'clinicId_1_isActive_1',
        }
      );

      const rawPagination = ((result as any).meta ?? result.pagination ?? {}) as Record<
        string,
        any
      >;
      const hasNext = Boolean(rawPagination.hasNext ?? rawPagination.hasNextPage);
      const lastDoc = result.data[result.data.length - 1] as
        | { _id?: unknown; createdAt?: Date }
        | undefined;
      const nextCursor =
        hasNext && lastDoc?._id && lastDoc?.createdAt
          ? encodeCursor({ createdAt: new Date(lastDoc.createdAt), id: String(lastDoc._id) })
          : rawPagination.nextCursor ?? null;

      const payload = {
        data: result.data.map(toPatientResponse),
        pagination: { ...rawPagination, nextCursor },
      };

      // Cache the response payload (exclude status wrapper for reuse)
      await cache.set(cacheKey, payload, 60);

      return res.json({
        status: 'success',
        ...payload,
      });
    }

    const result = await paginate(
      PatientModel,
      filter,
      page,
      limit,
      { ...NEWEST_FIRST },
      { projection: listProjection }
    );
    const rawPagination = ((result as any).meta ?? result.pagination ?? {}) as Record<string, any>;
    const hasNext = Boolean(rawPagination.hasNext ?? rawPagination.hasNextPage);
    const lastDoc = result.data[result.data.length - 1] as
      | { _id?: unknown; createdAt?: Date }
      | undefined;
    const nextCursor =
      hasNext && lastDoc?._id && lastDoc?.createdAt
        ? encodeCursor({ createdAt: new Date(lastDoc.createdAt), id: String(lastDoc._id) })
        : null;

    return res.json({
      status: 'success',
      data: result.data.map(toPatientResponse),
      pagination: { ...rawPagination, nextCursor },
    });
  })
);

// GET /patients/search
router.get(
  '/search',
  validateRequest({ query: patientSearchQuerySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const rawCursor =
      typeof req.query.cursor === 'string' && req.query.cursor.trim().length > 0
        ? req.query.cursor.trim()
        : undefined;
    const hasExplicitOffset = req.query.page !== undefined || req.query.offset !== undefined;

    if (rawCursor && hasExplicitOffset) {
      return res.status(400).json({
        error: 'ValidationError',
        message: 'Cannot combine cursor with page or offset pagination parameters',
      });
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));

    // Sanitize: trim and cap at 100 chars (schema enforces max, this is belt-and-suspenders)
    const q = String(req.query.q || '')
      .trim()
      .slice(0, 100);

    const filter: Record<string, any> = { clinicId: req.user!.clinicId };

    // Active filter — default true
    const activeParam = req.query.active;
    filter.isActive =
      typeof activeParam === 'boolean'
        ? activeParam
        : activeParam === undefined
          ? true
          : activeParam !== 'false';

    // Sex and riskLevel filters
    if (req.query.sex) filter.sex = req.query.sex;
    if (req.query.riskLevel) filter.riskLevel = req.query.riskLevel;

    // Age range → date-of-birth range
    const now = new Date();
    if (req.query.minAge !== undefined || req.query.maxAge !== undefined) {
      filter.dateOfBirth = {};
      if (req.query.maxAge !== undefined) {
        const minDob = new Date(now);
        minDob.setFullYear(minDob.getFullYear() - Number(req.query.maxAge) - 1);
        filter.dateOfBirth.$gte = minDob.toISOString().slice(0, 10);
      }
      if (req.query.minAge !== undefined) {
        const maxDob = new Date(now);
        maxDob.setFullYear(maxDob.getFullYear() - Number(req.query.minAge));
        filter.dateOfBirth.$lte = maxDob.toISOString().slice(0, 10);
      }
    }

    // Registration date range
    if (req.query.registeredAfter || req.query.registeredBefore) {
      filter.createdAt = {};
      if (req.query.registeredAfter)
        filter.createdAt.$gte = new Date(req.query.registeredAfter as string);
      if (req.query.registeredBefore)
        filter.createdAt.$lte = new Date(req.query.registeredBefore as string);
    }

    if (q) {
      if (rawCursor) {
        return res.status(400).json({
          error: 'BadRequest',
          message: 'Cursor pagination is not supported with full-text search q',
        });
      }
      // #1604 — Use the shared text-search helper (text index + relevance scoring)
      const result = await textSearch(PatientModel, q, filter, page, limit);
      const total = result.meta.total;
      return res.json({
        status: 'success',
        data: result.data.map(toPatientResponse),
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      });
    }

    if (rawCursor) {
      let position;
      try {
        position = decodePatientSearchCursor(rawCursor);
      } catch (err) {
        if (err instanceof InvalidCursorError) {
          return res.status(400).json({ error: 'InvalidCursor', message: err.message });
        }
        throw err;
      }

      const cursorQuery = combineFilters(filter, afterPatientSearchCursorFilter(position));
      const docs = (await PatientModel.find(cursorQuery)
        .sort(LAST_NAME_ASC)
        .limit(limit + 1)
        .lean()) as Array<Record<string, any>>;

      const hasMore = docs.length > limit;
      const pageDocs = hasMore ? docs.slice(0, limit) : docs;
      const last = pageDocs[pageDocs.length - 1];
      const nextCursor =
        hasMore && last && last._id
          ? encodePatientSearchCursor({
              lastName: String(last.lastName ?? ''),
              id: String(last._id),
            })
          : null;

      return res.json({
        status: 'success',
        data: pageDocs.map(toPatientResponse),
        meta: {
          limit,
          count: pageDocs.length,
          hasMore,
          hasNext: hasMore,
          nextCursor,
        },
      });
    }

    // No query & no cursor — return paginated list sorted deterministically by lastName, _id
    const result = await paginate(PatientModel, filter, page, limit, { ...LAST_NAME_ASC });
    const paginationMeta = ((result as any).meta ?? result.pagination ?? {}) as Record<string, any>;
    const total = Number(paginationMeta.total ?? 0);
    const totalPages = Math.ceil(total / limit);
    const hasNext = page < totalPages;
    const last = result.data[result.data.length - 1] as
      | { _id?: unknown; lastName?: string }
      | undefined;
    const nextCursor =
      hasNext && last?._id
        ? encodePatientSearchCursor({
            lastName: String(last.lastName ?? ''),
            id: String(last._id),
          })
        : null;

    return res.json({
      status: 'success',
      data: result.data.map(toPatientResponse),
      meta: { total, page, limit, totalPages, hasNext, hasMore: hasNext, nextCursor },
    });
  })
);

// GET /patients/potential-duplicates — ranked duplicate pairs for admin review
router.get(
  '/potential-duplicates',
  ADMIN_ROLES,
  asyncHandler(async (req: Request, res: Response) => {
    const minConfidence = Math.min(
      100,
      Math.max(0, parseInt(String(req.query.minConfidence ?? '60'), 10) || 60)
    );
    const pairs = await DuplicateDetectionService.findPotentialDuplicates(
      req.user!.clinicId.toString(),
      minConfidence
    );
    return res.json({ status: 'success', data: pairs, count: pairs.length });
  })
);

// GET /patients/:id
router.get(
  '/:id',
  cacheResponse(300, (req) => `${req.user?.clinicId}:patient:${req.params.id}`),
  asyncHandler(async (req: Request, res: Response) => {
    const doc = await PatientModel.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    // Patients outside the caller's care team (clinic) need a break-the-glass grant (#1493)
    if (!req.user!.isSuperAdmin && String(doc.clinicId) !== String(req.user!.clinicId)) {
      const grant = await findActiveGrant(req.user!.userId, String(doc._id));
      if (!grant) {
        return res.status(403).json({
          error: 'EmergencyAccessRequired',
          message:
            'This patient is outside your care team. Request emergency access to view the record.',
        });
      }
      req.emergencyAccess = {
        grantId: String(grant._id),
        patientId: String(doc._id),
        expiresAt: grant.expiresAt,
      };
      // Never cache a record served under a time-limited grant
      res.locals.skipCache = true;
      res.set('X-Emergency-Access-Expires', grant.expiresAt.toISOString());
    }

    // Does not fire on cache hits (served above by cacheResponse), so repeat views by the
    // same user within the 300s TTL are not individually logged — acceptable since the
    // originating access within that window is always recorded.
    auditLog(
      {
        action: 'PATIENT_VIEW',
        resourceType: 'Patient',
        resourceId: String(doc._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
      },
      req
    );
    return res.json({ status: 'success', data: toPatientResponse(doc) });
  })
);

// POST /patients
router.post(
  '/',
  WRITE_ROLES,
  checkSubscriptionLimit('patients'),
  validateRequest({ body: createPatientSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { firstName, lastName, dateOfBirth, sex, contactNumber, address } = req.body;
    const searchName = `${firstName} ${lastName}`.toLowerCase();
    // Never trust a client-supplied clinicId — always scope creation to the caller's own clinic
    // (see PENTEST_FINDINGS FIND-004).
    const targetClinicId = req.user!.clinicId;
    const systemId = await nextSystemId(targetClinicId);
    const doc = await withSpan('patient.create', { 'clinic.id': targetClinicId }, async () =>
      PatientModel.create({
        systemId,
        firstName,
        lastName,
        dateOfBirth: new Date(dateOfBirth),
        sex,
        contactNumber,
        address,
        clinicId: targetClinicId,
        isActive: true,
        searchName,
      })
    );
    emitToClinic(String(targetClinicId), 'patient:created', {
      patientId: String(doc._id),
    });
    patientsCreatedTotal.inc({ clinicId: targetClinicId });
    await incrementUsage(targetClinicId, 'patientCount');
    // #1071 — Invalidate the patient list cache for this clinic after creation
    await cache.invalidatePatientList(targetClinicId);
    return res.status(201).json({ status: 'success', data: toPatientResponse(doc) });
  })
);

// PUT /patients/:id
router.put(
  '/:id',
  WRITE_ROLES,
  validateRequest({ body: createPatientSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { firstName, lastName, dateOfBirth, sex, contactNumber, address } = req.body;
    const update: Record<string, any> = { contactNumber, address, sex };
    if (firstName) update.firstName = firstName;
    if (lastName) update.lastName = lastName;
    if (firstName || lastName) {
      update.searchName = `${firstName || ''} ${lastName || ''}`.toLowerCase().trim();
    }
    if (dateOfBirth) update.dateOfBirth = new Date(dateOfBirth);

    const clinicId = req.user!.clinicId;
    // Scope by clinicId so a caller can't update another clinic's patient by guessing its ID
    // (see PENTEST_FINDINGS FIND-004).
    const doc = await PatientModel.findOneAndUpdate({ _id: req.params.id, clinicId }, update, {
      new: true,
    });
    if (!doc) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    await Promise.all([
      cache.del(`${clinicId}:patient:${req.params.id}`),
      cache.delPattern(`${clinicId}:GET:/dashboard*`),
      cache.invalidatePatientList(clinicId), // #1071 — keep list pages consistent
    ]);

    return res.json({ status: 'success', data: toPatientResponse(doc) });
  })
);

// PATCH /patients/:id — partial update of allowed fields only
router.patch(
  '/:id',
  WRITE_ROLES,
  validateRequest({ body: updatePatientSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const disallowed = Object.keys(req.body).filter((k) => !ALLOWED_PATCH_FIELDS.has(k));
    if (disallowed.length > 0) {
      return res.status(400).json({
        error: 'BadRequest',
        message: `Field(s) not updatable: ${disallowed.join(', ')}`,
      });
    }

    const { firstName, lastName, dateOfBirth, sex, contactNumber, address } = req.body;
    const update: Record<string, any> = {};
    if (sex !== undefined) update.sex = sex;
    if (contactNumber !== undefined) update.contactNumber = contactNumber;
    if (address !== undefined) update.address = address;
    if (firstName !== undefined) update.firstName = firstName;
    if (lastName !== undefined) update.lastName = lastName;
    if (dateOfBirth !== undefined) update.dateOfBirth = new Date(dateOfBirth);

    if (firstName !== undefined || lastName !== undefined) {
      const doc = await findScopedPatient(req);
      if (!doc) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
      update.searchName = `${firstName ?? doc.firstName} ${lastName ?? doc.lastName}`
        .toLowerCase()
        .trim();
    }

    const updated = await PatientModel.findOneAndUpdate(
      { _id: req.params.id, clinicId: req.user!.clinicId },
      update,
      { new: true, runValidators: true }
    );
    if (!updated) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const clinicId = req.user!.clinicId;
    await Promise.all([
      cache.del(`${clinicId}:patient:${req.params.id}`),
      cache.delPattern(`${clinicId}:GET:/dashboard*`),
      cache.invalidatePatientList(clinicId), // #1071 — keep list pages consistent after partial update
    ]);

    return res.json({ status: 'success', data: toPatientResponse(updated) });
  })
);

// DELETE /patients/:id — soft delete
router.delete(
  '/:id',
  ADMIN_ROLES,
  asyncHandler(async (req: Request, res: Response) => {
    // Scope by clinicId so an admin can't deactivate another clinic's patient by guessing its ID
    // (see PENTEST_FINDINGS FIND-004).
    const doc = await PatientModel.findOneAndUpdate(
      { _id: req.params.id, clinicId: req.user!.clinicId },
      { isActive: false },
      { new: true }
    );
    if (!doc) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
    // #1071 — Invalidate list cache so deleted patient doesn't appear in paginated results
    await cache.invalidatePatientList(String(req.user!.clinicId));
    return res.json({ status: 'success', data: { id: String(doc._id), isActive: false } });
  })
);

// POST /patients/:id/messages — staff reply to patient portal message
router.post(
  '/:id/messages',
  requireStaff,
  validateRequest({ body: portalMessageCreateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    });

    if (!patient) {
      return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
    }

    const { subject, body, attachments, threadId, parentMessageId } = req.body as {
      subject: string;
      body: string;
      attachments?: any[];
      threadId?: string;
      parentMessageId?: string;
    };

    const message = await PortalMessageModel.create({
      clinicId: new Types.ObjectId(req.user!.clinicId),
      patientId: new Types.ObjectId(req.params.id),
      senderId: new Types.ObjectId(req.user!.userId),
      senderRole: req.user!.role,
      subject,
      body,
      direction: 'staff_to_patient',
      threadId: threadId ? new Types.ObjectId(threadId) : new Types.ObjectId(),
      parentMessageId: parentMessageId ? new Types.ObjectId(parentMessageId) : undefined,
      attachments,
    });

    const patientUser = await UserModel.findOne({
      clinicId: new Types.ObjectId(req.user!.clinicId),
      patientId: patient._id,
      role: 'PATIENT',
      isActive: true,
    }).lean();

    const patientName = `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || 'Patient';

    if (patientUser) {
      emitToUser(String(patientUser._id), 'portal:message:new', {
        messageId: String(message._id),
        threadId: String(message.threadId),
        clinicId: String(message.clinicId),
        patientId: String(message.patientId),
        subject: message.subject,
        body: message.body,
        direction: message.direction,
        createdAt: message.createdAt,
        senderRole: message.senderRole,
      });

      if (patientUser.email && patientUser.preferences?.emailNotifications !== false) {
        sendMail({
          to: patientUser.email,
          subject: `Reply from your care team`,
          html: `
            <p>Hi ${patientName},</p>
            <p>Your care team has replied to your portal message.</p>
            <p><strong>Subject:</strong> ${message.subject}</p>
            <p>${message.body}</p>
            <p>Please log in to the patient portal to view the full thread.</p>
          `,
        }).catch(() => undefined);
      }
    }

    emitToClinic(req.user!.clinicId, 'portal:message:new', {
      messageId: String(message._id),
      threadId: String(message.threadId),
      clinicId: String(message.clinicId),
      patientId: String(message.patientId),
      subject: message.subject,
      body: message.body,
      direction: message.direction,
      createdAt: message.createdAt,
      senderRole: message.senderRole,
    });

    return res.status(201).json({ status: 'success', data: message });
  })
);

// GET /patients/:id/payments
router.get(
  '/:id/payments',
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));

    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const result = await paginate(
      PaymentRecordModel,
      { patientId: req.params.id, clinicId: req.user!.clinicId },
      page,
      limit
    );
    return res.json({
      status: 'success',
      data: result.data.map(toPaymentResponse),
      meta: result.meta,
    });
  })
);

// GET /patients/:id/encounters
router.get(
  '/:id/encounters',
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));

    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const result = await paginate(
      EncounterModel,
      { patientId: req.params.id, clinicId: req.user!.clinicId, isActive: true },
      page,
      limit,
      { createdAt: -1 }
    );
    return res.json({
      status: 'success',
      data: result.data.map(toEncounterResponse),
      meta: result.meta,
    });
  })
);

// GET /patients/:id/prescriptions - All prescriptions for a patient (across encounters)
router.get(
  '/:id/prescriptions',
  asyncHandler(async (req: Request, res: Response) => {
    const encounters = await EncounterModel.find({
      patientId: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
      prescriptions: { $exists: true, $ne: [] },
    })
      .populate('prescriptions.prescribedBy', 'firstName lastName')
      .sort({ createdAt: -1 });

    // Flatten all prescriptions from all encounters
    const allPrescriptions = encounters.flatMap((encounter) => {
      return (encounter.prescriptions || []).map((prescription: any) => ({
        ...(prescription.toObject ? prescription.toObject() : prescription),
        encounterId: encounter._id,
        encounterDate: encounter.createdAt,
      }));
    });

    return res.json({
      status: 'success',
      data: allPrescriptions,
      meta: {
        total: allPrescriptions.length,
        encountersWithPrescriptions: encounters.length,
      },
    });
  })
);

// GET /patients/:id/vitals — all vital sign readings across encounters
// Query params: ?type=bloodPressure&from=2024-01-01&to=2024-12-31
router.get(
  '/:id/vitals',
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    });

    if (!patient) {
      return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
    }

    const filter: Record<string, unknown> = {
      patientId: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
      vitalSigns: { $exists: true, $ne: null },
    };

    if (req.query.from || req.query.to) {
      const dateFilter: Record<string, Date> = {};
      if (req.query.from) dateFilter.$gte = new Date(String(req.query.from));
      if (req.query.to) dateFilter.$lte = new Date(String(req.query.to));
      filter.createdAt = dateFilter;
    }

    const encounters = await EncounterModel.find(filter)
      .sort({ createdAt: 1 })
      .select('vitalSigns createdAt')
      .lean();

    const vitalType = req.query.type as string | undefined;

    const readings = encounters
      .filter((e) => e.vitalSigns && Object.keys(e.vitalSigns).length > 0)
      .map((e) => ({
        date: (e as any).createdAt,
        vitals: vitalType
          ? { [vitalType]: (e.vitalSigns as Record<string, unknown>)[vitalType] }
          : e.vitalSigns,
      }))
      .filter((r) => {
        if (!vitalType) return true;
        return (r.vitals as Record<string, unknown>)[vitalType] !== undefined;
      });

    return res.json({ status: 'success', data: readings });
  })
);

// GET /patients/:id/analytics — computed vital sign statistics
router.get(
  '/:id/analytics',
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

    const encounters = await EncounterModel.find({
      patientId: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    })
      .sort({ createdAt: 1 })
      .select('vitalSigns createdAt')
      .lean();

    // Blood pressure analytics
    const bpReadings = encounters
      .filter((e) => e.vitalSigns?.bloodPressure)
      .map((e) => {
        const [sys, dia] = (e.vitalSigns!.bloodPressure as string).split('/').map(Number);
        return { systolic: sys, diastolic: dia, date: (e as any).createdAt };
      })
      .filter((r) => !isNaN(r.systolic) && !isNaN(r.diastolic));

    const bpAnalytics =
      bpReadings.length > 0
        ? {
            latest: {
              systolic: bpReadings.at(-1)!.systolic,
              diastolic: bpReadings.at(-1)!.diastolic,
            },
            average: {
              systolic: Math.round(
                bpReadings.reduce((s, r) => s + r.systolic, 0) / bpReadings.length
              ),
              diastolic: Math.round(
                bpReadings.reduce((s, r) => s + r.diastolic, 0) / bpReadings.length
              ),
            },
            trend: calcTrend(bpReadings.slice(-5).map((r) => r.systolic)),
            readings: bpReadings.length,
          }
        : null;

    // Weight analytics
    const weightReadings = encounters
      .filter((e) => e.vitalSigns?.weight != null)
      .map((e) => ({ value: e.vitalSigns!.weight as number, date: (e as any).createdAt }));

    const weightAnalytics =
      weightReadings.length > 0
        ? (() => {
            const latest = weightReadings.at(-1)!.value;
            const thirtyDayStart = weightReadings.find((r) => r.date >= thirtyDaysAgo);
            const change30Days = thirtyDayStart
              ? +(latest - thirtyDayStart.value).toFixed(1)
              : null;
            return {
              latest,
              change30Days,
              trend: calcTrend(weightReadings.slice(-5).map((r) => r.value)),
            };
          })()
        : null;

    // Encounter frequency
    const encounterFrequency = {
      last30Days: encounters.filter((e) => (e as any).createdAt >= thirtyDaysAgo).length,
      last90Days: encounters.filter((e) => (e as any).createdAt >= ninetyDaysAgo).length,
    };

    return res.json({
      status: 'success',
      data: {
        bloodPressure: bpAnalytics,
        weight: weightAnalytics,
        encounterFrequency,
      },
    });
  })
);

// GET /patients/:id/lab-results — All lab results for a patient
router.get(
  '/:id/lab-results',
  asyncHandler(async (req: Request, res: Response) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'ValidationError', message: 'Invalid patient ID' });
    }
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const { sort = 'orderedAt', order = 'desc' } = req.query as Record<string, string>;
    const sortField = ['orderedAt', 'testName'].includes(sort) ? sort : 'orderedAt';
    const sortOrder: 1 | -1 = order === 'asc' ? 1 : -1;

    const result = await paginate(
      LabResultModel,
      { patientId: req.params.id, clinicId: req.user!.clinicId },
      page,
      limit,
      { [sortField]: sortOrder }
    );
    return res.json({ status: 'success', data: result.data, pagination: result.meta });
  })
);

// ── Allergy endpoints ─────────────────────────────────────────────────────────

// GET /patients/:id/allergies
router.get(
  '/:id/allergies',
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
    return res.json({ status: 'success', data: patient.allergies.filter((a) => a.isActive) });
  })
);

// POST /patients/:id/allergies
router.post(
  '/:id/allergies',
  WRITE_ROLES,
  validateRequest({ body: createAllergySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const allergy = {
      ...req.body,
      recordedBy: req.user!.userId,
      recordedAt: new Date(),
      isActive: true,
      ...(req.body.onsetDate && { onsetDate: new Date(req.body.onsetDate) }),
    };
    patient.allergies.push(allergy as any);
    await patient.save();

    const added = patient.allergies[patient.allergies.length - 1];
    auditLog(
      {
        action: 'ALLERGY_CREATE',
        resourceType: 'Patient',
        resourceId: String(patient._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
        metadata: { allergen: allergy.allergen, severity: allergy.severity },
      },
      req
    );
    return res.status(201).json({ status: 'success', data: added });
  })
);

// PUT /patients/:id/allergies/:allergyId
router.put(
  '/:id/allergies/:allergyId',
  WRITE_ROLES,
  validateRequest({ body: updateAllergySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const allergy = patient.allergies.id(req.params.allergyId);
    if (!allergy) return res.status(404).json({ error: 'NotFound', message: 'Allergy not found' });

    Object.assign(allergy, req.body);
    await patient.save();

    auditLog(
      {
        action: 'ALLERGY_UPDATE',
        resourceType: 'Patient',
        resourceId: String(patient._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
        metadata: { allergyId: req.params.allergyId },
      },
      req
    );
    return res.json({ status: 'success', data: allergy });
  })
);

// DELETE /patients/:id/allergies/:allergyId — soft delete
router.delete(
  '/:id/allergies/:allergyId',
  WRITE_ROLES,
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const allergy = patient.allergies.id(req.params.allergyId);
    if (!allergy) return res.status(404).json({ error: 'NotFound', message: 'Allergy not found' });

    allergy.isActive = false;
    await patient.save();

    auditLog(
      {
        action: 'ALLERGY_DELETE',
        resourceType: 'Patient',
        resourceId: String(patient._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
        metadata: { allergyId: req.params.allergyId },
      },
      req
    );
    return res.json({ status: 'success', data: { id: req.params.allergyId, isActive: false } });
  })
);

// ── Insurance endpoints ───────────────────────────────────────────────────────

/**
 * @swagger
 * /patients/{id}/insurance:
 *   get:
 *     summary: List all insurance records for a patient
 *     tags: [Patients]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *         description: Patient MongoDB ObjectId
 *     responses:
 *       200:
 *         description: List of insurance records
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status: { type: string, example: success }
 *                 data:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/Insurance' }
 *       404:
 *         description: Patient not found
 */
router.get(
  '/:id/insurance',
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    }).select('insurance');
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
    return res.json({ status: 'success', data: patient.insurance ?? [] });
  })
);

/**
 * @swagger
 * /patients/{id}/insurance:
 *   post:
 *     summary: Add an insurance record to a patient
 *     tags: [Patients]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/CreateInsurance' }
 *     responses:
 *       201:
 *         description: Insurance record created
 *       400:
 *         description: Validation error
 *       404:
 *         description: Patient not found
 */
router.post(
  '/:id/insurance',
  WRITE_ROLES,
  validateRequest({ body: createInsuranceSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    if (!patient.insurance) patient.insurance = [];

    // Enforce a single primary — demote existing primary if new one is primary
    if (req.body.isPrimary) {
      patient.insurance.forEach((ins) => (ins.isPrimary = false));
    }

    patient.insurance.push(req.body);
    await patient.save();

    const added = patient.insurance[patient.insurance.length - 1];

    auditLog(
      {
        action: 'INSURANCE_CREATE',
        resourceType: 'Patient',
        resourceId: String(patient._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
        metadata: { provider: req.body.provider, coverageType: req.body.coverageType },
      },
      req
    );

    return res.status(201).json({ status: 'success', data: added });
  })
);

/**
 * @swagger
 * /patients/{id}/insurance/{insuranceId}:
 *   put:
 *     summary: Update an insurance record
 *     tags: [Patients]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: insuranceId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/CreateInsurance' }
 *     responses:
 *       200:
 *         description: Insurance record updated
 *       404:
 *         description: Patient or insurance record not found
 */
router.put(
  '/:id/insurance/:insuranceId',
  WRITE_ROLES,
  validateRequest({ body: createInsuranceSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const ins = patient.insurance?.id(req.params.insuranceId);
    if (!ins)
      return res.status(404).json({ error: 'NotFound', message: 'Insurance record not found' });

    // Enforce single primary
    if (req.body.isPrimary) {
      patient.insurance!.forEach((i) => (i.isPrimary = false));
    }

    Object.assign(ins, req.body);
    await patient.save();

    auditLog(
      {
        action: 'INSURANCE_UPDATE',
        resourceType: 'Patient',
        resourceId: String(patient._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
        metadata: { insuranceId: req.params.insuranceId },
      },
      req
    );

    return res.json({ status: 'success', data: ins });
  })
);

/**
 * @swagger
 * /patients/{id}/insurance/{insuranceId}:
 *   patch:
 *     summary: Partially update an insurance record
 *     tags: [Patients]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: insuranceId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/UpdateInsurance' }
 *     responses:
 *       200:
 *         description: Insurance record updated
 *       404:
 *         description: Patient or insurance record not found
 */
router.patch(
  '/:id/insurance/:insuranceId',
  WRITE_ROLES,
  validateRequest({ body: updateInsuranceSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const ins = patient.insurance?.id(req.params.insuranceId);
    if (!ins)
      return res.status(404).json({ error: 'NotFound', message: 'Insurance record not found' });

    if (req.body.isPrimary) {
      patient.insurance!.forEach((i) => (i.isPrimary = false));
    }

    Object.assign(ins, req.body);
    await patient.save();

    auditLog(
      {
        action: 'INSURANCE_UPDATE',
        resourceType: 'Patient',
        resourceId: String(patient._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
        metadata: { insuranceId: req.params.insuranceId },
      },
      req
    );

    return res.json({ status: 'success', data: ins });
  })
);

/**
 * @swagger
 * /patients/{id}/insurance/{insuranceId}:
 *   delete:
 *     summary: Delete an insurance record
 *     tags: [Patients]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: insuranceId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Insurance record deleted
 *       404:
 *         description: Patient or insurance record not found
 */
router.delete(
  '/:id/insurance/:insuranceId',
  WRITE_ROLES,
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
    });
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const index = patient.insurance?.findIndex((ins) => String(ins._id) === req.params.insuranceId);
    if (index === undefined || index === -1) {
      return res.status(404).json({ error: 'NotFound', message: 'Insurance record not found' });
    }

    patient.insurance!.splice(index, 1);
    await patient.save();

    auditLog(
      {
        action: 'INSURANCE_DELETE',
        resourceType: 'Patient',
        resourceId: String(patient._id),
        userId: req.user!.userId,
        clinicId: req.user!.clinicId,
        metadata: { insuranceId: req.params.insuranceId },
      },
      req
    );

    return res.json({ status: 'success', data: { id: req.params.insuranceId, deleted: true } });
  })
);

// POST /patients/import — bulk CSV import (CLINIC_ADMIN only)
import { parse } from 'csv-parse/sync';
import { csvUploadMiddleware, handleCsvUploadError } from '@api/middlewares/csv-upload.middleware';
import { ImportLogModel } from './models/import-log.model';

const MAX_ROWS = 10_000;
const MAX_ERRORS = 100;
const BATCH_SIZE = 100;

router.post(
  '/import',
  ADMIN_ROLES,
  csvUploadMiddleware,
  handleCsvUploadError,
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      return res.status(400).json({ error: 'ValidationError', message: 'CSV file is required' });
    }

    const clinicId = req.user!.clinicId;
    const userId = req.user!.userId;

    let rows: Record<string, string>[];
    try {
      rows = parse(req.file.buffer, { columns: true, skip_empty_lines: true, trim: true });
    } catch {
      return res.status(400).json({ error: 'ParseError', message: 'Invalid CSV format' });
    }

    if (rows.length > MAX_ROWS) {
      return res
        .status(400)
        .json({ error: 'ValidationError', message: `Maximum ${MAX_ROWS} rows allowed` });
    }

    const errors: { row: number; field: string; error: string }[] = [];
    let importedCount = 0;
    let skippedCount = 0;

    // Process in batches of BATCH_SIZE
    for (let batchStart = 0; batchStart < rows.length; batchStart += BATCH_SIZE) {
      if (errors.length >= MAX_ERRORS) break;
      const batch = rows.slice(batchStart, batchStart + BATCH_SIZE);

      await Promise.allSettled(
        batch.map(async (row, idx) => {
          const rowNum = batchStart + idx + 2; // 1-indexed + header row
          if (errors.length >= MAX_ERRORS) {
            skippedCount++;
            return;
          }

          // Validate with Zod
          const parsed = createPatientSchema.safeParse({
            firstName: row.firstName,
            lastName: row.lastName,
            dateOfBirth: row.dateOfBirth,
            sex: row.sex,
            contactNumber: row.contactNumber || undefined,
            address: row.address || undefined,
          });

          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            errors.push({ row: rowNum, field: issue.path[0] as string, error: issue.message });
            skippedCount++;
            return;
          }

          // Duplicate check: same name + DOB in this clinic
          const searchName = `${parsed.data.firstName} ${parsed.data.lastName}`.toLowerCase();
          const exists = await PatientModel.exists({
            clinicId,
            searchName,
            dateOfBirth: parsed.data.dateOfBirth,
          });
          if (exists) {
            skippedCount++;
            return;
          }

          const systemId = await nextSystemId(String(clinicId));
          await PatientModel.create({
            ...parsed.data,
            systemId,
            clinicId,
            searchName,
            isActive: true,
          });
          importedCount++;
        })
      );
    }

    await ImportLogModel.create({
      clinicId,
      importedBy: userId,
      totalRows: rows.length,
      importedCount,
      skippedCount,
      errorCount: errors.length,
      fileName: req.file.originalname,
      errors,
    });

    return res.status(200).json({
      status: 'success',
      data: { total: rows.length, imported: importedCount, skipped: skippedCount, errors },
    });
  })
);

/**
 * Load a patient scoped to the caller's clinic (#1769).
 *
 * Returns `null` when the patient does not exist *or* belongs to another clinic, so callers
 * respond with 404 and never leak the existence of cross-tenant records. Denied cross-clinic
 * attempts are recorded in the audit log.
 */
async function findScopedPatient(
  req: Request,
  projection?: string
): Promise<InstanceType<typeof PatientModel> | null> {
  const clinicId = req.user!.clinicId;
  const query = PatientModel.findOne({ _id: req.params.id, clinicId });
  if (projection) query.select(projection);
  const patient = await query;

  if (!patient) {
    // Distinguish "does not exist" from "exists in another clinic" for auditing purposes only.
    const existsElsewhere = await PatientModel.exists({ _id: req.params.id });
    if (existsElsewhere) {
      auditLog(
        {
          action: 'CROSS_CLINIC_ACCESS_DENIED',
          resourceType: 'Patient',
          resourceId: String(req.params.id),
          userId: req.user!.userId,
          clinicId,
          metadata: { path: req.originalUrl, method: req.method },
        },
        req
      );
    }
  }

  return patient;
}

// GET /patients/:id/emergency-contacts
router.get(
  '/:id/emergency-contacts',
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await findScopedPatient(req, 'emergencyContacts');
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
    return res.json({ status: 'success', data: patient.emergencyContacts || [] });
  })
);

// POST /patients/:id/emergency-contacts
router.post(
  '/:id/emergency-contacts',
  WRITE_ROLES,
  validateRequest({ body: createEmergencyContactSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, relationship, phone, email, address, isPrimary } = req.body;
    const patient = await findScopedPatient(req);
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    if (!patient.emergencyContacts) patient.emergencyContacts = [];
    if (patient.emergencyContacts.length >= 3) {
      return res.status(400).json({
        error: 'ValidationError',
        message: 'Maximum 3 emergency contacts allowed per patient',
      });
    }

    if (isPrimary) {
      patient.emergencyContacts.forEach((c) => (c.isPrimary = false));
    }

    patient.emergencyContacts.push({
      name,
      relationship,
      phone,
      email,
      address,
      isPrimary: isPrimary || false,
    });
    await patient.save();

    return res.status(201).json({
      status: 'success',
      data: patient.emergencyContacts[patient.emergencyContacts.length - 1],
    });
  })
);

// PUT /patients/:id/emergency-contacts/:contactId
router.put(
  '/:id/emergency-contacts/:contactId',
  WRITE_ROLES,
  validateRequest({ body: updateEmergencyContactSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, relationship, phone, email, address, isPrimary } = req.body;
    const patient = await findScopedPatient(req);
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const contact = patient.emergencyContacts?.find((c) => String(c._id) === req.params.contactId);
    if (!contact) {
      return res.status(404).json({ error: 'NotFound', message: 'Emergency contact not found' });
    }

    if (name !== undefined) contact.name = name;
    if (relationship !== undefined) contact.relationship = relationship;
    if (phone !== undefined) contact.phone = phone;
    if (email !== undefined) contact.email = email;
    if (address !== undefined) contact.address = address;
    if (isPrimary !== undefined) {
      if (isPrimary) {
        patient.emergencyContacts!.forEach((c) => (c.isPrimary = false));
      }
      contact.isPrimary = isPrimary;
    }

    await patient.save();
    return res.json({ status: 'success', data: contact });
  })
);

// DELETE /patients/:id/emergency-contacts/:contactId
router.delete(
  '/:id/emergency-contacts/:contactId',
  WRITE_ROLES,
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await findScopedPatient(req);
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const index = patient.emergencyContacts?.findIndex(
      (c) => String(c._id) === req.params.contactId
    );
    if (index === undefined || index === -1) {
      return res.status(404).json({ error: 'NotFound', message: 'Emergency contact not found' });
    }

    patient.emergencyContacts!.splice(index, 1);
    await patient.save();
    return res.json({ status: 'success', data: { id: req.params.contactId, deleted: true } });
  })
);

// POST /patients/:id/emergency-alert (DOCTOR only)
router.post(
  '/:id/emergency-alert',
  requireRoles('DOCTOR', 'CLINIC_ADMIN', 'SUPER_ADMIN'),
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await findScopedPatient(req);
    if (!patient) return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });

    const primaryContact = patient.emergencyContacts?.find((c) => c.isPrimary);
    if (!primaryContact) {
      return res.status(400).json({
        error: 'ValidationError',
        message: 'No primary emergency contact set',
      });
    }

    const clinic = await (
      await import('../clinics/clinic.model')
    ).ClinicModel.findById(patient.clinicId);
    const clinicName = clinic?.name || 'Our Clinic';
    const clinicPhone = clinic?.phone || 'N/A';

    const message = `Your family member ${patient.firstName} is receiving emergency care at ${clinicName}. Please call ${clinicPhone}.`;

    // Log the alert (in production, would send SMS/email)
    await auditLog(req.user!.id, 'EMERGENCY_ALERT_SENT', {
      patientId: String(patient._id),
      contactName: primaryContact.name,
      contactPhone: primaryContact.phone,
      message,
    });

    return res.json({
      status: 'success',
      data: {
        contactName: primaryContact.name,
        contactPhone: primaryContact.phone,
        message,
        sentAt: new Date(),
      },
    });
  })
);

// ── Merge / Unmerge (CLINIC_ADMIN+ only) ─────────────────────────────────────

// POST /patients/check-duplicates
router.post('/check-duplicates', asyncHandler(DuplicateController.checkDuplicates));

// POST /patients/:id/merge/:duplicateId  — body: { confirm: true }
router.post(
  '/:id/merge/:duplicateId',
  requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN'),
  asyncHandler(DuplicateController.mergePatients)
);

// POST /patients/unmerge/:mergeLogId  — body: { confirm: true }
router.post(
  '/unmerge/:mergeLogId',
  requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN'),
  asyncHandler(DuplicateController.unmergePatients)
);

export const patientRoutes = router;

// GET /api/v1/patients/:id/risk-history
router.get(
  '/:id/risk-history',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const { RiskScoreHistoryModel } = await import('./models/risk-score-history.model');
    const history = await RiskScoreHistoryModel.find({
      patientId: req.params.id,
      clinicId: req.user!.clinicId,
    })
      .sort({ calculatedAt: -1 })
      .limit(20)
      .lean();
    return res.json({ status: 'success', data: history });
  })
);

// ── Health Score endpoints ────────────────────────────────────────────────────

// POST /api/v1/patients/:id/calculate-health-score
router.post(
  '/:id/calculate-health-score',
  WRITE_ROLES,
  asyncHandler(async (req: Request, res: Response) => {
    const { healthScoreService } = await import('./health-score.service');
    const score = await healthScoreService.calculateHealthScore({
      patientId: req.params.id,
      clinicId: req.user!.clinicId.toString(),
    });
    return res.json({ status: 'success', data: { healthScore: score, calculatedAt: new Date() } });
  })
);

// GET /api/v1/patients/:id/health-score
router.get(
  '/:id/health-score',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const { healthScoreService } = await import('./health-score.service');
    const healthScore = await healthScoreService.getHealthScore(req.params.id);
    if (!healthScore)
      return res.status(404).json({ error: 'NotFound', message: 'Health score not found' });
    return res.json({ status: 'success', data: healthScore });
  })
);

// GET /api/v1/patients/:id/health-score/history
router.get(
  '/:id/health-score/history',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const { healthScoreService } = await import('./health-score.service');
    const limit = Math.min(parseInt(req.query.limit as string) || 10, 100);
    const history = await healthScoreService.getHealthScoreHistory(req.params.id, limit);
    return res.json({ status: 'success', data: { history } });
  })
);

// POST /api/v1/patients/:id/interpret-health-score
router.post(
  '/:id/interpret-health-score',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const { healthScoreService } = await import('./health-score.service');
    const { aiService } = await import('../ai/ai.service');
    const healthScore = await healthScoreService.getHealthScore(req.params.id);
    if (!healthScore)
      return res.status(404).json({ error: 'NotFound', message: 'Health score not found' });

    const interpretation = await aiService.interpretHealthScore({
      score: healthScore.healthScore,
      factors:
        healthScore.healthScoreHistory[healthScore.healthScoreHistory.length - 1]?.factors || [],
    });
    return res.json({ status: 'success', data: { interpretation } });
  })
);

// Mount communications router
router.use('/:id/communications', communicationsRouter);

/**
 * @swagger
 * /patients/{id}/risk-explanation:
 *   get:
 *     summary: Get AI-generated risk factor explanation and recommendations for a patient
 *     tags: [Patients]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *         description: Patient MongoDB ObjectId
 *     responses:
 *       200:
 *         description: Risk explanation with factor weights, trends, and recommendations
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status: { type: string, example: success }
 *                 data:
 *                   type: object
 *                   properties:
 *                     riskScore: { type: number }
 *                     riskLevel: { type: string }
 *                     factorWeights:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           factor: { type: string }
 *                           weight: { type: number }
 *                           percentage: { type: number }
 *                           trend: { type: string, enum: [improving, stable, worsening] }
 *                     naturalLanguageExplanation: { type: string }
 *                     recommendations: { type: array, items: { type: string } }
 *                     disclaimer: { type: string }
 *       404:
 *         description: Patient not found or no risk assessment available
 */
// GET /patients/:id/risk-explanation
router.get(
  '/:id/risk-explanation',
  asyncHandler(async (req: Request, res: Response) => {
    const patient = await PatientModel.findOne({
      _id: req.params.id,
      clinicId: req.user!.clinicId,
      isActive: true,
    }).lean();

    if (!patient) {
      return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
    }

    if (!patient.riskScore || !patient.riskLevel || !patient.riskFactors?.length) {
      return res.status(404).json({
        error: 'NotFound',
        message: 'No risk assessment available for this patient. Run an assessment first.',
      });
    }

    // Fetch last 2 risk history entries to compute factor trends
    const { RiskScoreHistoryModel } = await import('./models/risk-score-history.model');
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'ValidationError', message: 'Invalid patient ID' });
    }
    const history = await RiskScoreHistoryModel.find({
      patientId: req.params.id,
      clinicId: req.user!.clinicId,
    })
      .sort({ calculatedAt: -1 })
      .limit(2)
      .lean();

    const previousFactors: string[] = history[1]?.riskFactors ?? [];

    // Build factor weights array with trend indicators
    const rawWeights: Record<string, number> =
      (patient as any).riskFactorWeights instanceof Map
        ? Object.fromEntries((patient as any).riskFactorWeights)
        : ((patient as any).riskFactorWeights ?? {});

    const { buildFactorBreakdown, getImprovedFactors } = await import('../ai/risk-calculator');
    const factorWeights = buildFactorBreakdown(
      patient.riskFactors,
      rawWeights,
      previousFactors,
      history.length >= 2
    );

    // Factors that were present before but are gone now = improving
    const improvedFactors = getImprovedFactors(patient.riskFactors, previousFactors);

    // Generate AI explanation + recommendations
    const { isAIServiceAvailable, AI_DISCLAIMER } = await import('../ai/ai.service');

    let naturalLanguageExplanation: string;
    let recommendations: string[];

    if (isAIServiceAvailable()) {
      const { llmClient, LLMUnavailableError } = await import('@api/lib/llm');

      const prompt = `You are a clinical decision support AI. A patient has a risk score of ${patient.riskScore}/100 (${patient.riskLevel} risk).

Contributing risk factors and their point weights:
${factorWeights.map((f) => `- ${f.factor}: ${f.weight} points (${f.percentage}% of total)`).join('\n')}
${improvedFactors.length ? `\nFactors that have improved since last assessment:\n${improvedFactors.map((f) => `- ${f}`).join('\n')}` : ''}

Return ONLY valid JSON (no markdown) with this exact schema:
{
  "explanation": "string — 2-3 sentence plain-language explanation of why this patient is at ${patient.riskLevel} risk, referencing the top contributing factors",
  "recommendations": ["string"] — array of 3-5 specific, actionable clinical recommendations to address the highest-weight risk factors
}`;

      try {
        const text = (
          await llmClient.generateText(prompt, {
            responseMimeType: 'application/json',
            feature: 'patient.risk-explanation',
          })
        ).trim();
        const json = text.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
        const parsed = JSON.parse(json);
        naturalLanguageExplanation = parsed.explanation ?? '';
        recommendations = Array.isArray(parsed.recommendations) ? parsed.recommendations : [];
      } catch (err) {
        if (err instanceof LLMUnavailableError) {
          return res.status(503).json({
            error: 'AI_UNAVAILABLE',
            message: 'The AI provider is currently unavailable. Please try again later.',
          });
        }
        naturalLanguageExplanation = `This patient has a ${patient.riskLevel} risk score of ${patient.riskScore}/100. The primary contributing factors are: ${patient.riskFactors.slice(0, 3).join(', ')}.`;
        recommendations = ['Consult with the care team to review the identified risk factors.'];
      }
    } else {
      naturalLanguageExplanation = `This patient has a ${patient.riskLevel} risk score of ${patient.riskScore}/100. The primary contributing factors are: ${patient.riskFactors.slice(0, 3).join(', ')}.`;
      recommendations = ['Consult with the care team to review the identified risk factors.'];
    }

    return res.json({
      status: 'success',
      data: {
        riskScore: patient.riskScore,
        riskLevel: patient.riskLevel,
        lastCalculatedAt: patient.lastRiskCalculatedAt,
        factorWeights,
        improvedFactors,
        naturalLanguageExplanation,
        recommendations,
        disclaimer:
          'AI-generated explanation for clinical assistance only. Not a substitute for professional medical judgment.',
      },
    });
  })
);

export const patientRoutes = router;
