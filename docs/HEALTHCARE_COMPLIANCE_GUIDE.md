# Healthcare Compliance Guide

Compliance controls:

- Minimum necessary access to PHI.
- Audit every PHI read, write, export, and delete.
- Encrypt PHI in transit and at rest.
- Maintain incident response and breach notification procedures.
- Validate third-party processors and BAAs before production use.

## Audit Log Retention, Legal Holds, and WORM Archival

Audit logs are **never** deleted automatically by a MongoDB TTL index. Automatic TTL expiration can destroy records subject to litigation holds or stricter state/regional retention laws without creating a verifiable archive.

### Retention Minimums & Per-Clinic / Jurisdiction Policies

- **HIPAA Mandatory Minimum**: `2,190` days (6 years) per 45 CFR § 164.530(j). Policies with shorter retention periods are rejected at both the API and model layers.
- **Built-in Jurisdiction Minimums**:
  | Jurisdiction | Code | Minimum Retention |
  | --- | --- | --- |
  | US Federal (HIPAA) | `US_FEDERAL` | 6 years (`2,190` days) |
  | California | `US_CA` | 7 years (`2,555` days) |
  | New York | `US_NY` | 6 years (`2,190` days) |
  | Massachusetts | `US_MA` | 7 years (`2,555` days) |
  | Texas | `US_TX` | 7 years (`2,555` days) |
  | EU (GDPR harmonized) | `EU_GDPR` | 6 years (`2,190` days) |
  | UK (NHS Code of Practice) | `UK_NHS` | 8 years (`2,920` days) |
  | Custom | `CUSTOM` | >= 6 years (`2,190` days) |
- Clinics (via `CLINIC_ADMIN` or `SUPER_ADMIN`) can configure their jurisdiction and retention period via `GET /audit-logs/retention` and `PUT /audit-logs/retention`.

### Legal Holds (Litigation Hold)

Records under legal hold are **never deleted** by the archival job:

- **Clinic-wide hold** (`scope: 'CLINIC'`): Suspends all audit log archival deletion for the clinic until explicitly released.
- **Patient-specific hold** (`scope: 'PATIENT'`): Suspends deletion of all audit records matching the patient's `resourceId` or `metadata.patientId` within that clinic while allowing unrelated expired records to be archived normally.
- **Record-level hold** (`legalHold: true` on an `AuditLog` document): Prevents that individual record from being purged.
- Manage holds via `GET /audit-logs/legal-holds`, `POST /audit-logs/legal-holds`, and `POST /audit-logs/legal-holds/:id/release`. Every hold placement and release is itself recorded in the audit log.

### Scheduled WORM Archival & Verification

The scheduled `audit-log-archival` job runs daily at `03:00 UTC` (configurable via `JOB_AUDIT_LOG_ARCHIVAL_CRON` and `JOB_AUDIT_LOG_ARCHIVAL_ENABLED`):

1. Resolves each clinic's effective retention period (`>= 2,190` days) and active legal holds.
2. Exports eligible expired records in deterministic NDJSON batches to S3 with **S3 Object Lock (WORM)** (`COMPLIANCE` mode by default, or `GOVERNANCE`), `AES256` server-side encryption, and a SHA-256 object checksum.
3. Reads back the uploaded object from S3 and verifies both its SHA-256 checksum and exact record count before recording a manifest in `audit_archives`.
4. Deletes **only** the verified batch IDs from MongoDB. If upload or verification fails, deletion is aborted and no records are removed.
5. Archives can be re-verified on demand via `GET /audit-logs/archives` and `POST /audit-logs/archives/:archiveId/verify`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `AUDIT_ARCHIVE_S3_BUCKET` | *(required for archival)* | S3 bucket with Object Lock enabled for WORM audit archives. If unset, archival is skipped and no records are deleted. |
| `AUDIT_ARCHIVE_S3_PREFIX` | `audit-archives` | Key prefix within the archive bucket. |
| `AWS_REGION` | `us-east-1` | AWS region for the archive S3 client. |
| `S3_ENDPOINT` | *(optional)* | Custom S3-compatible endpoint (e.g., MinIO with Object Lock). |
| `JOB_AUDIT_LOG_ARCHIVAL_CRON` | `0 0 3 * * *` | Cron schedule (UTC) for the archival job. |
| `JOB_AUDIT_LOG_ARCHIVAL_ENABLED` | `true` | Set to `false` to disable scheduled archival. |
