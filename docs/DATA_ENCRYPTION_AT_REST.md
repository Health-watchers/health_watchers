# Data Encryption At Rest

This document describes how Health Watchers encrypts Protected Health Information (PHI), credentials, audit logs, documents, and backups at rest, along with current implementation gaps.

For the full HIPAA control audit and open remediation items, see [`HIPAA_COMPLIANCE_CHECKLIST.md`](./HIPAA_COMPLIANCE_CHECKLIST.md).

---

## Application-Level Encryption Keys

All encryption environment variables are validated by [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts) and documented in [`ENV_REFERENCE.md`](./ENV_REFERENCE.md):

| Variable | Format | Purpose | Implementation |
|----------|--------|---------|----------------|
| `FIELD_ENCRYPTION_KEY` | 64-char hex (32-byte AES-256-GCM) | Encrypts `Patient` PHI fields (`contactNumber`, `address`, `dateOfBirth`, `nationalId`, and `insurance.{policyNumber,groupNumber,insuranceNumber}`) | [`apps/api/src/lib/encrypt.ts`](../apps/api/src/lib/encrypt.ts), [`apps/api/src/modules/patients/models/patient.model.ts`](../apps/api/src/modules/patients/models/patient.model.ts) |
| `FIELD_ENCRYPTION_KEY_VERSION` | Positive integer string (default `1`) | Active key version prefix (`v<n>:iv:ct:tag`) for dual-read rotation; previous keys supplied via `FIELD_ENCRYPTION_KEY_V<n>` | [`apps/api/src/lib/encrypt.ts`](../apps/api/src/lib/encrypt.ts) |
| `FIELD_ENCRYPTION_BLIND_INDEX_KEY` | 64-char hex (32-byte HMAC-SHA256) | Deterministic blind-index pepper for equality lookups on encrypted PHI (`contactNumberHash`, `nationalIdHash`, `insuranceNumberHash`) | [`apps/api/src/lib/encrypt.ts`](../apps/api/src/lib/encrypt.ts) |
| `AUDIT_ENCRYPTION_KEY` | 64-char hex (32-byte AES-256-GCM) | Encrypts audit log payloads at rest | [`apps/api/src/modules/audit/audit-encryption.service.ts`](../apps/api/src/modules/audit/audit-encryption.service.ts) |
| `DOCUMENT_ENCRYPTION_KEY` | 64-char hex or base64 32-byte key | Envelope encryption for uploaded patient documents | [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts) |
| `KEYPAIR_ENCRYPTION_KEY` | AES-256 key | Encrypts stored clinic Stellar keypairs | [`apps/api/src/modules/clinics/keypair.service.ts`](../apps/api/src/modules/clinics/keypair.service.ts) |
| `BACKUP_ENCRYPTION_KEY` | Passphrase (min 32 chars) | AES-256 encryption for MongoDB backup archives | [`.github/workflows/backup.yml`](../.github/workflows/backup.yml) |
| `AWS_SECRETS_MANAGER_SECRET_ID` | Secrets Manager secret ARN/ID | Optional bootstrap hydration of `FIELD_ENCRYPTION_KEY` from AWS Secrets Manager | [`apps/api/src/lib/secrets-manager.ts`](../apps/api/src/lib/secrets-manager.ts) |

---

## Storage-Layer Encryption

- **MongoDB (`MONGO_URI`):** Production deployments must enable WiredTiger encryption-at-rest (or managed Atlas/DocumentDB KMS encryption) with TLS required on all connections.
- **Object Storage (`S3_BUCKET`):** Enable S3 Server-Side Encryption (SSE-KMS) in addition to application-level `DOCUMENT_ENCRYPTION_KEY` envelope encryption.

---

## Key Rotation (Dual-Read)

`apps/api/src/lib/encrypt.ts` prefixes ciphertexts with `v<version>:` to support zero-downtime rotation:

1. Generate a new 32-byte hex key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. Preserve the previous key in `FIELD_ENCRYPTION_KEY_V<old_version>`.
3. Set `FIELD_ENCRYPTION_KEY` to the new key and increment `FIELD_ENCRYPTION_KEY_VERSION`.
4. Re-encrypt existing records and audit any decrypt failures before retiring the old key.

---

## Known Implementation Gaps (Tracked under #1859)

- **Optional keys at runtime:** `FIELD_ENCRYPTION_KEY`, `AUDIT_ENCRYPTION_KEY`, `DOCUMENT_ENCRYPTION_KEY`, and `BACKUP_ENCRYPTION_KEY` are currently `.optional()` in `apps/api/src/config/env.schema.ts` and do not cause a hard exit in production when unset.
- **Unencrypted clinical collections:** `Encounter` and `LabResult` clinical fields are not yet covered by application-level field encryption.
- **Unencrypted client offline caches:** Mobile (`apps/mobile/`) and Web PWA (`apps/web/`) offline storage do not yet encrypt cached PHI on device.
