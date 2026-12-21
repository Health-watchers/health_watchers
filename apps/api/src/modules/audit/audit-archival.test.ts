import { Types } from 'mongoose';
import { AuditLogModel } from './audit.model';
import {
  AuditArchiveManifestModel,
  AuditLegalHoldModel,
  AuditRetentionPolicyModel,
  JURISDICTION_MIN_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
} from './audit-retention.model';
import {
  ArchiveUploadInput,
  ArchiveUploadResult,
  AuditArchiveStorage,
  archiveExpiredAuditLogs,
  placeLegalHold,
  releaseLegalHold,
  resolveRetentionDays,
  setRetentionPolicy,
  verifyArchiveById,
} from './audit-archival.service';

class InMemoryWormStorage implements AuditArchiveStorage {
  public readonly objects = new Map<string, { payload: Buffer; input: ArchiveUploadInput }>();
  public corruptOnRead = false;

  async putArchive(input: ArchiveUploadInput): Promise<ArchiveUploadResult> {
    const bucket = 'test-worm-bucket';
    const objectKey = `audit-archives/${input.clinicId}/${input.archiveId}.ndjson`;
    this.objects.set(`${bucket}/${objectKey}`, {
      payload: Buffer.from(input.payload),
      input,
    });
    return {
      bucket,
      objectKey,
      sha256Checksum: input.sha256Hex,
    };
  }

  async readArchive(bucket: string, objectKey: string): Promise<Buffer> {
    const entry = this.objects.get(`${bucket}/${objectKey}`);
    if (!entry) {
      throw new Error(`Object not found: ${bucket}/${objectKey}`);
    }
    if (this.corruptOnRead) {
      return Buffer.from('corrupted-payload\n', 'utf8');
    }
    return Buffer.from(entry.payload);
  }
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe('Audit Log Retention, Legal Holds, and WORM Archival (#1858)', () => {
  const clinicId = new Types.ObjectId();
  const adminUserId = new Types.ObjectId();

  beforeEach(async () => {
    await Promise.all([
      AuditLogModel.collection.deleteMany({}),
      AuditRetentionPolicyModel.deleteMany({}),
      AuditLegalHoldModel.deleteMany({}),
      AuditArchiveManifestModel.deleteMany({}),
    ]);
  });

  describe('Retention policy minimums', () => {
    it('enforces the 6-year HIPAA minimum floor by default', () => {
      expect(resolveRetentionDays(null)).toBe(MIN_RETENTION_DAYS);
      expect(resolveRetentionDays({ jurisdiction: 'US_FEDERAL', retentionDays: 90 })).toBe(
        MIN_RETENTION_DAYS
      );
    });

    it('enforces stricter jurisdiction minimums (e.g., US_CA 7 years, UK_NHS 8 years)', () => {
      expect(resolveRetentionDays({ jurisdiction: 'US_CA', retentionDays: 6 * 365 })).toBe(
        JURISDICTION_MIN_RETENTION_DAYS.US_CA
      );
      expect(resolveRetentionDays({ jurisdiction: 'UK_NHS' })).toBe(
        JURISDICTION_MIN_RETENTION_DAYS.UK_NHS
      );
    });

    it('rejects saving a policy below the 6-year HIPAA or jurisdiction minimum', async () => {
      await expect(
        setRetentionPolicy({
          clinicId,
          jurisdiction: 'US_FEDERAL',
          retentionDays: 365 * 5,
          updatedBy: adminUserId,
        })
      ).rejects.toThrow(/at least 2190 days/);

      await expect(
        setRetentionPolicy({
          clinicId,
          jurisdiction: 'US_CA',
          retentionDays: 365 * 6,
          updatedBy: adminUserId,
        })
      ).rejects.toThrow(/at least 2555 days/);
    });
  });

  describe('archiveExpiredAuditLogs', () => {
    it('archives expired logs to WORM storage, verifies checksum, and deletes only verified expired logs', async () => {
      const now = new Date('2030-01-01T00:00:00.000Z');
      const expiredTs = new Date(now.getTime() - (MIN_RETENTION_DAYS + 30) * MS_PER_DAY);
      const recentTs = new Date(now.getTime() - 30 * MS_PER_DAY);

      await AuditLogModel.collection.insertMany([
        {
          clinicId,
          action: 'PATIENT_VIEW',
          resourceType: 'Patient',
          resourceId: 'patient-old-1',
          outcome: 'SUCCESS',
          timestamp: expiredTs,
        },
        {
          clinicId,
          action: 'PATIENT_VIEW',
          resourceType: 'Patient',
          resourceId: 'patient-recent-1',
          outcome: 'SUCCESS',
          timestamp: recentTs,
        },
      ]);

      const storage = new InMemoryWormStorage();
      const summary = await archiveExpiredAuditLogs({
        now,
        storage,
        clinicIds: [clinicId],
      });

      expect(summary.archivedCount).toBe(1);
      expect(summary.deletedCount).toBe(1);
      expect(summary.archivesCreated).toBe(1);
      expect(summary.errors).toHaveLength(0);

      // Recent record remains in MongoDB; expired record was removed
      const remaining = await AuditLogModel.collection.find({ clinicId }).toArray();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.resourceId).toBe('patient-recent-1');

      // Archive manifest is recorded and re-verifiable
      const manifests = await AuditArchiveManifestModel.find({
        clinicId: String(clinicId),
      }).lean();
      expect(manifests).toHaveLength(1);
      const manifest = manifests[0];
      expect(manifest?.verified).toBe(true);
      expect(manifest?.deletedFromPrimary).toBe(true);
      expect(manifest?.objectLockMode).toBe('COMPLIANCE');

      const verifyResult = await verifyArchiveById(manifest!.archiveId, storage);
      expect(verifyResult?.valid).toBe(true);
      expect(verifyResult?.actualRecordCount).toBe(1);
    });

    it('aborts deletion when archive verification fails', async () => {
      const now = new Date('2030-01-01T00:00:00.000Z');
      const expiredTs = new Date(now.getTime() - (MIN_RETENTION_DAYS + 60) * MS_PER_DAY);

      await AuditLogModel.collection.insertOne({
        clinicId,
        action: 'PATIENT_VIEW',
        resourceType: 'Patient',
        resourceId: 'patient-old-corrupt',
        outcome: 'SUCCESS',
        timestamp: expiredTs,
      });

      const storage = new InMemoryWormStorage();
      storage.corruptOnRead = true;

      const summary = await archiveExpiredAuditLogs({
        now,
        storage,
        clinicIds: [clinicId],
      });

      expect(summary.deletedCount).toBe(0);
      expect(summary.errors).toHaveLength(1);
      expect(summary.errors[0]).toMatch(/verification failed/i);

      // Record must still exist in MongoDB
      const count = await AuditLogModel.collection.countDocuments({ clinicId });
      expect(count).toBe(1);
    });

    it('never deletes records when a clinic-level legal hold is active', async () => {
      const now = new Date('2030-01-01T00:00:00.000Z');
      const expiredTs = new Date(now.getTime() - (MIN_RETENTION_DAYS + 100) * MS_PER_DAY);

      await AuditLogModel.collection.insertOne({
        clinicId,
        action: 'PATIENT_VIEW',
        resourceType: 'Patient',
        resourceId: 'patient-clinic-hold',
        outcome: 'SUCCESS',
        timestamp: expiredTs,
      });

      const hold = await placeLegalHold({
        scope: 'CLINIC',
        clinicId,
        reason: 'Pending regulatory inquiry',
        caseReference: 'CASE-2030-01',
        placedBy: adminUserId,
      });

      const storage = new InMemoryWormStorage();
      const heldSummary = await archiveExpiredAuditLogs({
        now,
        storage,
        clinicIds: [clinicId],
      });

      expect(heldSummary.archivedCount).toBe(0);
      expect(heldSummary.deletedCount).toBe(0);
      expect(heldSummary.skippedLegalHoldCount).toBe(1);
      expect(await AuditLogModel.collection.countDocuments({ clinicId })).toBe(1);

      // Once released, the record can be archived and purged
      await releaseLegalHold({
        holdId: hold._id,
        clinicId,
        releasedBy: adminUserId,
        releaseReason: 'Inquiry closed',
      });

      const postReleaseSummary = await archiveExpiredAuditLogs({
        now,
        storage,
        clinicIds: [clinicId],
      });
      expect(postReleaseSummary.archivedCount).toBe(1);
      expect(postReleaseSummary.deletedCount).toBe(1);
    });

    it('skips records under patient-level or record-level legal hold while archiving non-held records', async () => {
      const now = new Date('2030-01-01T00:00:00.000Z');
      const expiredTs = new Date(now.getTime() - (MIN_RETENTION_DAYS + 100) * MS_PER_DAY);

      await AuditLogModel.collection.insertMany([
        {
          clinicId,
          action: 'PATIENT_VIEW',
          resourceType: 'Patient',
          resourceId: 'patient-held',
          outcome: 'SUCCESS',
          timestamp: expiredTs,
        },
        {
          clinicId,
          action: 'ENCOUNTER_VIEW',
          resourceType: 'Encounter',
          resourceId: 'enc-1',
          metadata: { patientId: 'patient-held' },
          outcome: 'SUCCESS',
          timestamp: expiredTs,
        },
        {
          clinicId,
          action: 'LOGIN_SUCCESS',
          outcome: 'SUCCESS',
          legalHold: true,
          timestamp: expiredTs,
        },
        {
          clinicId,
          action: 'PATIENT_VIEW',
          resourceType: 'Patient',
          resourceId: 'patient-not-held',
          outcome: 'SUCCESS',
          timestamp: expiredTs,
        },
      ]);

      await placeLegalHold({
        scope: 'PATIENT',
        clinicId,
        patientId: 'patient-held',
        reason: 'Active patient litigation',
        placedBy: adminUserId,
      });

      const storage = new InMemoryWormStorage();
      const summary = await archiveExpiredAuditLogs({
        now,
        storage,
        clinicIds: [clinicId],
      });

      expect(summary.archivedCount).toBe(1);
      expect(summary.deletedCount).toBe(1);
      expect(summary.skippedLegalHoldCount).toBe(3);

      const remaining = await AuditLogModel.collection.find({ clinicId }).toArray();
      expect(remaining).toHaveLength(3);
      expect(remaining.some((r) => r.resourceId === 'patient-not-held')).toBe(false);
    });
  });
});
