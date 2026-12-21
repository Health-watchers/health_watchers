import { Db } from 'mongodb';

/**
 * Originally created a 6-year MongoDB TTL index (`audit_logs_ttl_6yr`) on
 * `audit_logs.timestamp` per HIPAA 45 CFR § 164.312(b) (#339).
 *
 * Replaced in #1858: automatic MongoDB TTL deletion cannot respect litigation
 * holds or per-jurisdiction retention periods and does not archive logs to
 * immutable cold storage (S3 Object Lock / WORM) prior to purge.
 *
 * This migration now drops any existing `audit_logs_ttl_6yr` TTL index and
 * creates a non-TTL index to support the scheduled archival job instead.
 */
export async function up(db: Db): Promise<void> {
  const collection = db.collection('audit_logs');

  await collection.dropIndex('audit_logs_ttl_6yr').catch(() => {
    // Index may not exist on fresh databases
  });

  await collection.createIndex(
    { clinicId: 1, timestamp: 1 },
    { name: 'audit_logs_retention_lookup' }
  );
}

export async function down(db: Db): Promise<void> {
  await db
    .collection('audit_logs')
    .dropIndex('audit_logs_retention_lookup')
    .catch(() => {});
}
