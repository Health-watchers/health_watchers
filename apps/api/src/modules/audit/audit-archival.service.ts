import { createHash, randomUUID } from 'crypto';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ObjectLockMode as AwsObjectLockMode,
} from '@aws-sdk/client-s3';
import { Types } from 'mongoose';
import logger from '../../utils/logger';
import { AuditLogModel } from './audit.model';
import {
  AuditArchiveManifest,
  AuditArchiveManifestModel,
  AuditLegalHold,
  AuditLegalHoldModel,
  AuditRetentionPolicy,
  AuditRetentionPolicyModel,
  JURISDICTION_MIN_RETENTION_DAYS,
  LegalHoldScope,
  MIN_RETENTION_DAYS,
  ObjectLockMode,
  RetentionJurisdiction,
} from './audit-retention.model';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_BATCH_SIZE = 1000;

export interface ArchiveUploadInput {
  archiveId: string;
  clinicId: string;
  payload: Buffer;
  sha256Hex: string;
  sha256Base64: string;
  recordCount: number;
  fromTimestamp: Date;
  toTimestamp: Date;
  objectLockMode: ObjectLockMode;
  retainUntilDate: Date;
}

export interface ArchiveUploadResult {
  bucket: string;
  objectKey: string;
  sha256Checksum: string;
}

export interface ArchiveVerificationResult {
  archiveId: string;
  valid: boolean;
  expectedChecksum: string;
  actualChecksum?: string | undefined;
  expectedRecordCount: number;
  actualRecordCount?: number | undefined;
  verifiedAt: Date;
  reason?: string | undefined;
}

/**
 * Storage abstraction for immutable (WORM) audit archive storage.
 * Production uses S3 Object Lock (`S3AuditArchiveStorage`); tests can inject an in-memory mock.
 */
export interface AuditArchiveStorage {
  putArchive(input: ArchiveUploadInput): Promise<ArchiveUploadResult>;
  readArchive(bucket: string, objectKey: string): Promise<Buffer>;
}

/**
 * S3 Object Lock (WORM) archive backend.
 * Objects are uploaded with SHA-256 checksums, server-side AES-256 encryption,
 * and S3 Object Lock (`COMPLIANCE` or `GOVERNANCE`) so archived audit records
 * cannot be overwritten or deleted before `retainUntilDate`.
 */
export class S3AuditArchiveStorage implements AuditArchiveStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;

  constructor(options?: {
    bucket?: string | undefined;
    prefix?: string | undefined;
    region?: string | undefined;
    endpoint?: string | undefined;
    client?: S3Client | undefined;
  }) {
    const bucket = options?.bucket ?? process.env.AUDIT_ARCHIVE_S3_BUCKET ?? '';
    if (!bucket) {
      throw new Error('AUDIT_ARCHIVE_S3_BUCKET must be configured for audit log archival');
    }
    this.bucket = bucket;
    this.prefix = (options?.prefix ?? process.env.AUDIT_ARCHIVE_S3_PREFIX ?? 'audit-archives').replace(
      /^\/+|\/+$/g,
      ''
    );
    this.client =
      options?.client ??
      new S3Client({
        region: options?.region ?? process.env.AWS_REGION ?? 'us-east-1',
        ...(options?.endpoint || process.env.S3_ENDPOINT
          ? {
              endpoint: options?.endpoint ?? process.env.S3_ENDPOINT,
              forcePathStyle: true,
            }
          : {}),
      });
  }

  async putArchive(input: ArchiveUploadInput): Promise<ArchiveUploadResult> {
    const yearMonth = input.fromTimestamp.toISOString().slice(0, 7);
    const objectKey = `${this.prefix}/${input.clinicId}/${yearMonth}/${input.archiveId}.ndjson`;

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        Body: input.payload,
        ContentType: 'application/x-ndjson',
        ServerSideEncryption: 'AES256',
        ChecksumSHA256: input.sha256Base64,
        ObjectLockMode: input.objectLockMode as AwsObjectLockMode,
        ObjectLockRetainUntilDate: input.retainUntilDate,
        Metadata: {
          'archive-id': input.archiveId,
          'clinic-id': input.clinicId,
          'record-count': String(input.recordCount),
          'sha256-hex': input.sha256Hex,
          'from-timestamp': input.fromTimestamp.toISOString(),
          'to-timestamp': input.toTimestamp.toISOString(),
        },
      })
    );

    return {
      bucket: this.bucket,
      objectKey,
      sha256Checksum: input.sha256Hex,
    };
  }

  async readArchive(bucket: string, objectKey: string): Promise<Buffer> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: objectKey,
      })
    );
    if (!response.Body) {
      throw new Error(`Archive object ${bucket}/${objectKey} returned empty body`);
    }
    const bytes = await response.Body.transformToByteArray();
    return Buffer.from(bytes);
  }
}

// ── Retention Policy Helpers ──────────────────────────────────────────────────

/**
 * Resolve the effective retention period (in days) for a clinic or jurisdiction.
 * Always enforces the HIPAA 6-year minimum (`MIN_RETENTION_DAYS`) and any stricter
 * jurisdiction floor.
 */
export function resolveRetentionDays(policy?: {
  jurisdiction?: RetentionJurisdiction | undefined;
  retentionDays?: number | undefined;
} | null): number {
  const jurisdiction: RetentionJurisdiction = policy?.jurisdiction ?? 'US_FEDERAL';
  const jurisdictionFloor = JURISDICTION_MIN_RETENTION_DAYS[jurisdiction] ?? MIN_RETENTION_DAYS;
  const configured = policy?.retentionDays ?? jurisdictionFloor;
  return Math.max(MIN_RETENTION_DAYS, jurisdictionFloor, configured);
}

/**
 * Create or update a clinic's audit retention policy.
 * Rejects any retention period below the 6-year HIPAA floor or the jurisdiction minimum.
 */
export async function setRetentionPolicy(params: {
  clinicId: string | Types.ObjectId;
  jurisdiction: RetentionJurisdiction;
  retentionDays: number;
  objectLockMode?: ObjectLockMode | undefined;
  archiveRetentionDays?: number | undefined;
  updatedBy?: string | Types.ObjectId | undefined;
}): Promise<AuditRetentionPolicy> {
  const jurisdictionFloor =
    JURISDICTION_MIN_RETENTION_DAYS[params.jurisdiction] ?? MIN_RETENTION_DAYS;
  const minRequired = Math.max(MIN_RETENTION_DAYS, jurisdictionFloor);

  if (!Number.isInteger(params.retentionDays) || params.retentionDays < minRequired) {
    throw new Error(
      `Retention period must be at least ${minRequired} days for jurisdiction ${params.jurisdiction} (HIPAA minimum is ${MIN_RETENTION_DAYS} days)`
    );
  }

  const archiveRetentionDays = params.archiveRetentionDays ?? params.retentionDays;
  if (!Number.isInteger(archiveRetentionDays) || archiveRetentionDays < MIN_RETENTION_DAYS) {
    throw new Error(
      `Archive retention period must be at least ${MIN_RETENTION_DAYS} days (6 years)`
    );
  }

  const clinicObjectId = new Types.ObjectId(String(params.clinicId));
  const objectLockMode: ObjectLockMode = params.objectLockMode ?? 'COMPLIANCE';

  const doc = await AuditRetentionPolicyModel.findOneAndUpdate(
    { clinicId: clinicObjectId },
    {
      $set: {
        clinicId: clinicObjectId,
        jurisdiction: params.jurisdiction,
        retentionDays: params.retentionDays,
        objectLockMode,
        archiveRetentionDays,
        ...(params.updatedBy ? { updatedBy: new Types.ObjectId(String(params.updatedBy)) } : {}),
      },
    },
    { upsert: true, new: true }
  ).lean<AuditRetentionPolicy>();

  if (!doc) {
    throw new Error('Failed to save audit retention policy');
  }
  return doc;
}

export async function getRetentionPolicy(
  clinicId: string | Types.ObjectId
): Promise<AuditRetentionPolicy | null> {
  return AuditRetentionPolicyModel.findOne({
    clinicId: new Types.ObjectId(String(clinicId)),
  }).lean<AuditRetentionPolicy | null>();
}

// ── Legal Hold Helpers ────────────────────────────────────────────────────────

export interface ActiveLegalHoldContext {
  clinicOnHold: boolean;
  heldPatientIds: Set<string>;
}

/**
 * Place a litigation/legal hold on a clinic (blocks all audit deletion for that clinic)
 * or on a specific patient within a clinic (blocks deletion of any audit records for that patient).
 */
export async function placeLegalHold(params: {
  scope: LegalHoldScope;
  clinicId: string | Types.ObjectId;
  patientId?: string | undefined;
  reason: string;
  caseReference?: string | undefined;
  placedBy: string | Types.ObjectId;
}): Promise<AuditLegalHold & { _id: Types.ObjectId }> {
  if (params.scope === 'PATIENT' && (!params.patientId || !params.patientId.trim())) {
    throw new Error('patientId is required when placing a PATIENT legal hold');
  }
  if (!params.reason || !params.reason.trim()) {
    throw new Error('A reason is required when placing a legal hold');
  }

  const created = await AuditLegalHoldModel.create({
    scope: params.scope,
    clinicId: new Types.ObjectId(String(params.clinicId)),
    ...(params.scope === 'PATIENT' && params.patientId
      ? { patientId: params.patientId.trim() }
      : {}),
    active: true,
    reason: params.reason.trim(),
    ...(params.caseReference ? { caseReference: params.caseReference.trim() } : {}),
    placedBy: new Types.ObjectId(String(params.placedBy)),
    placedAt: new Date(),
  });

  return created.toObject() as AuditLegalHold & { _id: Types.ObjectId };
}

/**
 * Release an active legal hold (preserving the hold record for auditability).
 */
export async function releaseLegalHold(params: {
  holdId: string | Types.ObjectId;
  clinicId?: string | Types.ObjectId | undefined;
  releasedBy: string | Types.ObjectId;
  releaseReason: string;
}): Promise<(AuditLegalHold & { _id: Types.ObjectId }) | null> {
  if (!params.releaseReason || !params.releaseReason.trim()) {
    throw new Error('A releaseReason is required when releasing a legal hold');
  }

  const filter: Record<string, unknown> = {
    _id: new Types.ObjectId(String(params.holdId)),
    active: true,
  };
  if (params.clinicId) {
    filter.clinicId = new Types.ObjectId(String(params.clinicId));
  }

  return AuditLegalHoldModel.findOneAndUpdate(
    filter,
    {
      $set: {
        active: false,
        releasedBy: new Types.ObjectId(String(params.releasedBy)),
        releasedAt: new Date(),
        releaseReason: params.releaseReason.trim(),
      },
    },
    { new: true }
  ).lean<(AuditLegalHold & { _id: Types.ObjectId }) | null>();
}

export async function listLegalHolds(params: {
  clinicId?: string | Types.ObjectId | undefined;
  activeOnly?: boolean | undefined;
}): Promise<Array<AuditLegalHold & { _id: Types.ObjectId }>> {
  const filter: Record<string, unknown> = {};
  if (params.clinicId) {
    filter.clinicId = new Types.ObjectId(String(params.clinicId));
  }
  if (params.activeOnly) {
    filter.active = true;
  }
  return AuditLegalHoldModel.find(filter)
    .sort({ placedAt: -1 })
    .lean<Array<AuditLegalHold & { _id: Types.ObjectId }>>();
}

/**
 * Load all active legal holds for a clinic (clinic-wide hold + held patient IDs).
 */
export async function getActiveLegalHoldContext(
  clinicId: string | Types.ObjectId
): Promise<ActiveLegalHoldContext> {
  const holds = await AuditLegalHoldModel.find({
    clinicId: new Types.ObjectId(String(clinicId)),
    active: true,
  }).lean<AuditLegalHold[]>();

  let clinicOnHold = false;
  const heldPatientIds = new Set<string>();

  for (const hold of holds) {
    if (hold.scope === 'CLINIC') {
      clinicOnHold = true;
    } else if (hold.scope === 'PATIENT' && hold.patientId) {
      heldPatientIds.add(hold.patientId);
    }
  }

  return { clinicOnHold, heldPatientIds };
}

// ── Serialization & Verification ──────────────────────────────────────────────

/**
 * Serialize audit records into deterministic NDJSON and compute SHA-256 digests.
 */
export function serializeAuditBatch(records: Record<string, unknown>[]): {
  payload: Buffer;
  sha256Hex: string;
  sha256Base64: string;
} {
  const ndjson = records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  const payload = Buffer.from(ndjson, 'utf8');
  const hash = createHash('sha256').update(payload);
  const sha256Hex = hash.digest('hex');
  const sha256Base64 = Buffer.from(sha256Hex, 'hex').toString('base64');
  return { payload, sha256Hex, sha256Base64 };
}

/**
 * Verify an archived batch in WORM storage against its manifest checksum and record count.
 */
export async function verifyArchiveContent(
  manifest: Pick<
    AuditArchiveManifest,
    'archiveId' | 'bucket' | 'objectKey' | 'sha256Checksum' | 'recordCount'
  >,
  storage: AuditArchiveStorage
): Promise<ArchiveVerificationResult> {
  const verifiedAt = new Date();
  try {
    const payload = await storage.readArchive(manifest.bucket, manifest.objectKey);
    const actualChecksum = createHash('sha256').update(payload).digest('hex');
    const lines = payload
      .toString('utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    const actualRecordCount = lines.length;

    if (actualChecksum !== manifest.sha256Checksum) {
      return {
        archiveId: manifest.archiveId,
        valid: false,
        expectedChecksum: manifest.sha256Checksum,
        actualChecksum,
        expectedRecordCount: manifest.recordCount,
        actualRecordCount,
        verifiedAt,
        reason: 'SHA-256 checksum mismatch between manifest and WORM archive object',
      };
    }

    if (actualRecordCount !== manifest.recordCount) {
      return {
        archiveId: manifest.archiveId,
        valid: false,
        expectedChecksum: manifest.sha256Checksum,
        actualChecksum,
        expectedRecordCount: manifest.recordCount,
        actualRecordCount,
        verifiedAt,
        reason: 'Record count mismatch between manifest and WORM archive object',
      };
    }

    return {
      archiveId: manifest.archiveId,
      valid: true,
      expectedChecksum: manifest.sha256Checksum,
      actualChecksum,
      expectedRecordCount: manifest.recordCount,
      actualRecordCount,
      verifiedAt,
    };
  } catch (err) {
    return {
      archiveId: manifest.archiveId,
      valid: false,
      expectedChecksum: manifest.sha256Checksum,
      expectedRecordCount: manifest.recordCount,
      verifiedAt,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Verify a persisted archive manifest by `archiveId` and update its verification timestamp.
 */
export async function verifyArchiveById(
  archiveId: string,
  storage?: AuditArchiveStorage | undefined
): Promise<ArchiveVerificationResult | null> {
  const manifest = await AuditArchiveManifestModel.findOne({ archiveId }).lean<
    AuditArchiveManifest | null
  >();
  if (!manifest) return null;

  const backend = storage ?? new S3AuditArchiveStorage();
  const result = await verifyArchiveContent(manifest, backend);

  if (result.valid) {
    await AuditArchiveManifestModel.updateOne(
      { archiveId },
      { $set: { verified: true, verifiedAt: result.verifiedAt } }
    );
  }

  return result;
}

// ── Scheduled Archival Job ────────────────────────────────────────────────────

export interface ArchivalRunOptions {
  now?: Date | undefined;
  batchSize?: number | undefined;
  storage?: AuditArchiveStorage | undefined;
  /** Optional clinic filter (primarily for targeted runs/tests) */
  clinicIds?: Array<string | Types.ObjectId> | undefined;
}

export interface ArchivalRunSummary {
  archivedCount: number;
  deletedCount: number;
  skippedLegalHoldCount: number;
  archivesCreated: number;
  errors: string[];
}

/**
 * Scheduled audit log archival workflow (#1858):
 *   1. For each clinic (and unscoped global logs), resolve the retention period
 *      (always >= 6 years / 2,190 days and >= jurisdiction minimum).
 *   2. Check active clinic-level and patient-level legal holds; records under any
 *      legal hold (clinic, patient, or record-level `legalHold: true`) are NEVER deleted.
 *   3. Export expiring records in batches to immutable S3 Object Lock (WORM) storage.
 *   4. Read back and verify each uploaded archive's SHA-256 checksum & record count.
 *   5. Only after verification succeeds, persist the verified manifest and delete the
 *      exact verified batch from primary MongoDB storage.
 */
export async function archiveExpiredAuditLogs(
  options: ArchivalRunOptions = {}
): Promise<ArchivalRunSummary> {
  const summary: ArchivalRunSummary = {
    archivedCount: 0,
    deletedCount: 0,
    skippedLegalHoldCount: 0,
    archivesCreated: 0,
    errors: [],
  };

  if (!options.storage && !process.env.AUDIT_ARCHIVE_S3_BUCKET) {
    logger.warn(
      '[audit-archival] AUDIT_ARCHIVE_S3_BUCKET is not configured — skipping archival run without deleting any records'
    );
    return summary;
  }

  const storage = options.storage ?? new S3AuditArchiveStorage();
  const now = options.now ?? new Date();
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);

  // Discover distinct clinics (plus null for global/unscoped audit logs)
  const rawClinicScopes: Array<Types.ObjectId | null> = options.clinicIds
    ? options.clinicIds.map((id) => new Types.ObjectId(String(id)))
    : ((await AuditLogModel.collection.distinct('clinicId')) as Array<Types.ObjectId | null>);

  // Ensure null (global) scope is included when running full sweep
  const scopes: Array<Types.ObjectId | null> = [...rawClinicScopes];
  if (!options.clinicIds && !scopes.some((s) => s === null || s === undefined)) {
    scopes.push(null);
  }

  for (const clinicId of scopes) {
    const scopeLabel = clinicId ? String(clinicId) : 'global';

    try {
      const policy = clinicId ? await getRetentionPolicy(clinicId) : null;
      const retentionDays = resolveRetentionDays(policy);
      const cutoffDate = new Date(now.getTime() - retentionDays * MS_PER_DAY);
      const objectLockMode: ObjectLockMode = policy?.objectLockMode ?? 'COMPLIANCE';
      const archiveRetentionDays = Math.max(
        MIN_RETENTION_DAYS,
        policy?.archiveRetentionDays ?? retentionDays
      );

      // Check clinic-level and patient-level legal holds
      let heldPatientIds = new Set<string>();
      if (clinicId) {
        const holdCtx = await getActiveLegalHoldContext(clinicId);
        if (holdCtx.clinicOnHold) {
          const heldCount = await AuditLogModel.collection.countDocuments({
            clinicId,
            timestamp: { $lt: cutoffDate },
          });
          summary.skippedLegalHoldCount += heldCount;
          logger.info(
            { clinicId: scopeLabel, heldCount },
            '[audit-archival] Clinic is under active legal hold — skipping archival deletion'
          );
          continue;
        }
        heldPatientIds = holdCtx.heldPatientIds;
      }

      // Build base filter for this clinic's expired records
      const baseScopeFilter: Record<string, unknown> = clinicId
        ? { clinicId }
        : { $or: [{ clinicId: null }, { clinicId: { $exists: false } }] };

      // Count records protected by record-level or patient-level legal holds
      const heldClauses: Record<string, unknown>[] = [{ legalHold: true }];
      if (heldPatientIds.size > 0) {
        const heldList = Array.from(heldPatientIds);
        heldClauses.push(
          { resourceId: { $in: heldList } },
          { 'metadata.patientId': { $in: heldList } }
        );
      }

      const skippedInScope = await AuditLogModel.collection.countDocuments({
        ...baseScopeFilter,
        timestamp: { $lt: cutoffDate },
        $or: heldClauses,
      });
      summary.skippedLegalHoldCount += skippedInScope;

      // Eligible records: older than cutoff AND not under record-level or patient-level hold
      const eligibleFilter: Record<string, unknown> = {
        ...baseScopeFilter,
        timestamp: { $lt: cutoffDate },
        legalHold: { $ne: true },
        ...(heldPatientIds.size > 0
          ? {
              resourceId: { $nin: Array.from(heldPatientIds) },
              'metadata.patientId': { $nin: Array.from(heldPatientIds) },
            }
          : {}),
      };

      // Process in deterministic batches
      let hasMore = true;
      while (hasMore) {
        const batch = (await AuditLogModel.collection
          .find(eligibleFilter)
          .sort({ timestamp: 1, _id: 1 })
          .limit(batchSize)
          .toArray()) as Array<Record<string, unknown> & { _id: Types.ObjectId; timestamp: Date }>;

        if (batch.length === 0) {
          hasMore = false;
          break;
        }

        const firstRecord = batch[0];
        const lastRecord = batch[batch.length - 1];
        if (!firstRecord || !lastRecord) {
          hasMore = false;
          break;
        }

        const archiveId = `audit-${scopeLabel}-${randomUUID()}`;
        const fromTimestamp = new Date(firstRecord.timestamp);
        const toTimestamp = new Date(lastRecord.timestamp);
        const retainUntilDate = new Date(now.getTime() + archiveRetentionDays * MS_PER_DAY);
        const { payload, sha256Hex, sha256Base64 } = serializeAuditBatch(batch);

        // Step 1: Upload to immutable WORM storage
        const uploaded = await storage.putArchive({
          archiveId,
          clinicId: scopeLabel,
          payload,
          sha256Hex,
          sha256Base64,
          recordCount: batch.length,
          fromTimestamp,
          toTimestamp,
          objectLockMode,
          retainUntilDate,
        });

        // Step 2: Verify the uploaded archive BEFORE deleting from MongoDB
        const verification = await verifyArchiveContent(
          {
            archiveId,
            bucket: uploaded.bucket,
            objectKey: uploaded.objectKey,
            sha256Checksum: uploaded.sha256Checksum,
            recordCount: batch.length,
          },
          storage
        );

        if (!verification.valid) {
          const errMsg = `Archive verification failed for ${archiveId}: ${verification.reason ?? 'unknown error'}`;
          summary.errors.push(errMsg);
          logger.error(
            { archiveId, clinicId: scopeLabel, reason: verification.reason },
            '[audit-archival] Archive verification failed — aborting deletion to preserve records'
          );
          // Do NOT delete from primary storage; stop processing this clinic scope
          break;
        }

        // Step 3: Persist verified archive manifest
        await AuditArchiveManifestModel.create({
          archiveId,
          clinicId: scopeLabel,
          bucket: uploaded.bucket,
          objectKey: uploaded.objectKey,
          recordCount: batch.length,
          fromTimestamp,
          toTimestamp,
          sha256Checksum: uploaded.sha256Checksum,
          objectLockMode,
          retainUntilDate,
          verified: true,
          verifiedAt: verification.verifiedAt,
          deletedFromPrimary: false,
          createdAt: now,
        });

        // Step 4: Delete ONLY the exact verified batch IDs (re-guarding legalHold !== true)
        const idsToDelete = batch.map((doc) => doc._id);
        const deleteResult = await AuditLogModel.collection.deleteMany({
          _id: { $in: idsToDelete },
          legalHold: { $ne: true },
        });

        await AuditArchiveManifestModel.updateOne(
          { archiveId },
          { $set: { deletedFromPrimary: true, deletedAt: new Date() } }
        );

        summary.archivedCount += batch.length;
        summary.deletedCount += deleteResult.deletedCount;
        summary.archivesCreated += 1;

        logger.info(
          {
            archiveId,
            clinicId: scopeLabel,
            archivedCount: batch.length,
            deletedCount: deleteResult.deletedCount,
            objectKey: uploaded.objectKey,
          },
          '[audit-archival] Archived, verified, and purged expired audit log batch'
        );

        if (batch.length < batchSize) {
          hasMore = false;
        }
      }
    } catch (err) {
      const msg = `Archival failed for clinic ${scopeLabel}: ${err instanceof Error ? err.message : String(err)}`;
      summary.errors.push(msg);
      logger.error({ err, clinicId: scopeLabel }, '[audit-archival] Error during clinic archival');
    }
  }

  return summary;
}
