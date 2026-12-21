import { Db } from 'mongodb';

/**
 * Forward migration (#1858): remove automatic 6-year MongoDB TTL deletion on
 * `audit_logs` and add indexes for WORM archival, legal holds, and configurable
 * per-clinic/jurisdiction retention policies.
 */
export async function up(db: Db): Promise<void> {
  const auditLogs = db.collection('audit_logs');

  // Drop the auto-deleting TTL index if it was created by an earlier deployment
  await auditLogs.dropIndex('audit_logs_ttl_6yr').catch(() => {
    // Already dropped or never created
  });

  // Non-TTL indexes for efficient archival batch selection and legal-hold checks
  await auditLogs.createIndex(
    { clinicId: 1, timestamp: 1 },
    { name: 'audit_logs_retention_lookup' }
  );
  await auditLogs.createIndex(
    { legalHold: 1, timestamp: 1 },
    {
      name: 'audit_logs_legal_hold_partial',
      partialFilterExpression: { legalHold: true },
    }
  );

  // Indexes for retention policy, legal hold, and archive manifest collections
  await db
    .collection('audit_retention_policies')
    .createIndex({ clinicId: 1 }, { unique: true, name: 'audit_retention_clinic_unique' });

  await db
    .collection('audit_legal_holds')
    .createIndex(
      { clinicId: 1, active: 1, scope: 1 },
      { name: 'audit_legal_holds_clinic_active' }
    );
  await db
    .collection('audit_legal_holds')
    .createIndex(
      { clinicId: 1, patientId: 1, active: 1 },
      {
        name: 'audit_legal_holds_patient_active',
        partialFilterExpression: { scope: 'PATIENT', active: true },
      }
    );

  await db
    .collection('audit_archives')
    .createIndex({ archiveId: 1 }, { unique: true, name: 'audit_archives_id_unique' });
  await db
    .collection('audit_archives')
    .createIndex({ clinicId: 1, createdAt: -1 }, { name: 'audit_archives_clinic_created' });
}

export async function down(db: Db): Promise<void> {
  await db
    .collection('audit_logs')
    .dropIndex('audit_logs_legal_hold_partial')
    .catch(() => {});
  await db
    .collection('audit_logs')
    .dropIndex('audit_logs_retention_lookup')
    .catch(() => {});
  await db
    .collection('audit_retention_policies')
    .dropIndex('audit_retention_clinic_unique')
    .catch(() => {});
  await db
    .collection('audit_legal_holds')
    .dropIndex('audit_legal_holds_clinic_active')
    .catch(() => {});
  await db
    .collection('audit_legal_holds')
    .dropIndex('audit_legal_holds_patient_active')
    .catch(() => {});
  await db
    .collection('audit_archives')
    .dropIndex('audit_archives_id_unique')
    .catch(() => {});
  await db
    .collection('audit_archives')
    .dropIndex('audit_archives_clinic_created')
    .catch(() => {});
}
