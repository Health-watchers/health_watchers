# HIPAA Compliance Checklist & Implementation Audit

> **Compliance Posture:** Health Watchers is **designed to support HIPAA compliance**, not yet certified as HIPAA-compliant out of the box. Several technical and operational gaps remain open (tracked below) and must be closed before processing production ePHI under a Business Associate Agreement (BAA).

- **Owner:** Security & Compliance Lead (`@Health-watchers/security`)
- **Review Cadence:** Quarterly (first week of Q1, Q2, Q3, Q4) and on every release that modifies PHI models, authentication, AI/LLM integrations, or backup pipelines
- **Last Audited:** 2026-12-18
- **Next Scheduled Review:** 2027-03-18
- **Related Policies:** [`SECURITY.md`](../SECURITY.md), [`docs/SECURITY_POLICY.md`](./SECURITY_POLICY.md), [`docs/PHI_HANDLING_GUIDE.md`](./PHI_HANDLING_GUIDE.md), [`docs/DATA_ENCRYPTION_AT_REST.md`](./DATA_ENCRYPTION_AT_REST.md), [`docs/BAA_TEMPLATE.md`](./BAA_TEMPLATE.md)

---

## 1. Control Implementation Matrix

Every HIPAA Security Rule safeguard below is audited against the current codebase and linked to either verified code/test evidence or an open remediation gap.

| HIPAA Citation | Control | Status | Evidence / Tracking Gap |
|----------------|---------|--------|-------------------------|
| § 164.312(a)(2)(iv) | Patient PHI field-level encryption (AES-256-GCM) | **Partial** | Implemented for `Patient` (`contactNumber`, `address`, `dateOfBirth`, `nationalId`, `insurance.policyNumber`, `insurance.groupNumber`, `insurance.insuranceNumber`) in [`apps/api/src/modules/patients/models/patient.model.ts`](../apps/api/src/modules/patients/models/patient.model.ts) via [`apps/api/src/lib/encrypt.ts`](../apps/api/src/lib/encrypt.ts) (tested in [`apps/api/src/lib/encrypt.test.ts`](../apps/api/src/lib/encrypt.test.ts)). **Gap:** `FIELD_ENCRYPTION_KEY` is optional at runtime in [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts); `Encounter` and `LabResult` clinical fields are not yet field-encrypted (tracked under #1859). |
| § 164.312(a)(2)(iv) | Uploaded document envelope encryption at rest | **Partial** | Optional `DOCUMENT_ENCRYPTION_KEY` in [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts). **Gap:** Not enforced as mandatory in production; falls back to storage-layer encryption when unset (tracked under #1859). |
| § 164.312(a)(2)(iv) | Client-side / offline PHI encryption (Mobile & PWA) | **Gap / Open** | **Gap:** Mobile (`apps/mobile/`) and Web PWA (`apps/web/`) offline storage caches data on-device without application-level PHI encryption (tracked under #1859). |
| § 164.312(a)(1) | Unique user identification & JWT authentication | **Implemented** | Short-lived access tokens + refresh tokens validated in [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts) (`JWT_ACCESS_TOKEN_SECRET`, `JWT_REFRESH_TOKEN_SECRET` min 32 chars) and [`apps/api/src/modules/auth/`](../apps/api/src/modules/auth/). |
| § 164.312(a)(1) | Multi-tenant / clinic isolation & RBAC | **Partial** | Role-based filtering and clinic scoping implemented across controllers; **Gap:** cross-tenant access bugs remain open in patient and document routes and must be remediated before production multi-tenant deployment (tracked under #1859). |
| § 164.312(b) | Audit controls (PHI read/mutation logging) | **Implemented** | Request & mutation audit middleware in [`apps/api/src/middlewares/request-audit.middleware.ts`](../apps/api/src/middlewares/request-audit.middleware.ts) and [`apps/api/src/middlewares/mutation-audit.middleware.ts`](../apps/api/src/middlewares/mutation-audit.middleware.ts); audit schema in [`apps/api/src/modules/audit/audit.model.ts`](../apps/api/src/modules/audit/audit.model.ts); tamper-evident hash chain in [`apps/api/src/modules/audit/audit-chain.service.ts`](../apps/api/src/modules/audit/audit-chain.service.ts) (tested in [`apps/api/src/modules/audit/audit-chain.test.ts`](../apps/api/src/modules/audit/audit-chain.test.ts)). |
| § 164.312(b) | Audit log encryption at rest | **Partial** | Service implemented in [`apps/api/src/modules/audit/audit-encryption.service.ts`](../apps/api/src/modules/audit/audit-encryption.service.ts). **Gap:** `AUDIT_ENCRYPTION_KEY` is optional in [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts) and not enforced at startup in production (tracked under #1859). |
| § 164.312(c)(1) | Encrypted backups & disaster recovery verification | **Gap / Open** | Backup scripts and workflows exist in [`.github/workflows/backup.yml`](../.github/workflows/backup.yml) and [`.github/workflows/backup-verify.yml`](../.github/workflows/backup-verify.yml), and `BACKUP_ENCRYPTION_KEY` is defined in [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts). **Gap:** Automated backup jobs are currently failing and `BACKUP_ENCRYPTION_KEY` is optional at runtime (tracked under #1859). |
| § 164.312(e)(1) | Transmission security (TLS / HSTS / CORS) | **Implemented** | Helmet security headers, CORS allowlist (`ALLOWED_ORIGINS`, `WEB_URL`), and HTTPS proxy trust (`TRUST_PROXY`) in [`apps/api/src/app.ts`](../apps/api/src/app.ts). |
| § 164.312(d) | Webhook & link integrity (HMAC signing) | **Implemented** | `QR_CHECKIN_SECRET` and `TELEHEALTH_LINK_SECRET` are enforced as mandatory in production in [`apps/api/src/config/env.ts`](../apps/api/src/config/env.ts). |
| § 164.308(b)(1) | Business Associate Agreement (BAA) gate for third-party AI/LLM | **Gap / Open** | BAA template exists in [`docs/BAA_TEMPLATE.md`](./BAA_TEMPLATE.md), and de-identification package exists in [`packages/anonymize/`](../packages/anonymize/). **Gap:** [`apps/api/src/lib/llm/index.ts`](../apps/api/src/lib/llm/index.ts) and AI endpoints can transmit clinical text to an external LLM (Google Gemini) with no runtime BAA attestation gate or mandatory de-identification check (tracked under #1859). |
| § 164.312(b) | PHI redaction in structured logs & error tracking | **Implemented** | Pino redaction paths in [`apps/api/src/utils/logger.ts`](../apps/api/src/utils/logger.ts) and Sentry `beforeSend` PHI scrubber in [`apps/api/src/instrument.ts`](../apps/api/src/instrument.ts). |
| § 164.410 | Breach notification email transport | **Partial** | Production startup logs a warning if `SMTP_HOST` is unset ([`apps/api/src/config/env.ts`](../apps/api/src/config/env.ts)), but does not block startup. |

---

## 2. Currently Encrypted vs. Non-Encrypted PHI Fields

### Patient Model (`apps/api/src/modules/patients/models/patient.model.ts`)

- **Encrypted at rest (AES-256-GCM via `apps/api/src/lib/encrypt.ts`):**
  - `contactNumber` (blind-indexed via `contactNumberHash`)
  - `address`
  - `dateOfBirth`
  - `nationalId` (blind-indexed via `nationalIdHash`)
  - `insurance[].policyNumber`
  - `insurance[].groupNumber`
  - `insurance[].insuranceNumber` (blind-indexed via `insuranceNumberHash`)
- **Stored in plaintext (still PHI — require audit logging, clinic scoping, and storage-layer encryption):**
  - `firstName`, `lastName`, `sex`, `allergies`, `medications`, `diagnoses`, `surgicalHistory`, `emergencyContacts`

### Encounter & Lab Results Models

- **Current state:** Clinical fields in `Encounter` (chief complaint, SOAP notes, vitals, prescriptions) and `LabResult` are **not** yet field-level encrypted at the application layer. They rely on MongoDB storage-layer encryption, RBAC, and audit logging until field encryption is extended to those models (tracked under #1859).

---

## 3. Contributor Pre-Merge Checklist

Before merging any PR that touches PHI, verify:

- [ ] **Field encryption:** Any new identifier/contact/insurance PHI field on `Patient` is added to `PHI_FIELDS` or `INSURANCE_PHI_FIELDS` in `apps/api/src/modules/patients/models/patient.model.ts` (uses `encrypt()` / `decrypt()` from `apps/api/src/lib/encrypt.ts`).
- [ ] **Tenant isolation:** Every query and mutation scopes by `clinicId` from the authenticated session, never trusting a client-supplied `clinicId` without authorization checks.
- [ ] **Audit logging:** PHI reads and mutations are covered by `requestAuditMiddleware` / `mutationAuditMiddleware`, or write an explicit entry via `AuditService` when running outside Express (background jobs, scripts).
- [ ] **No PHI in logs/URLs/Sentry:** Never log patient objects, names, DOBs, national IDs, or clinical notes; add new sensitive body keys to `redact.paths` in `apps/api/src/utils/logger.ts` and `PHI_KEYS` in `apps/api/src/instrument.ts`.
- [ ] **Third-party / LLM safety:** Do not send unredacted PHI to external APIs or LLMs without a verified BAA and de-identification via `packages/anonymize/`.
- [ ] **Offline/client storage:** Do not persist raw PHI in `localStorage`, unencrypted IndexedDB, or unencrypted mobile AsyncStorage.

---

## 4. Quarterly Compliance Review Procedure

Every quarter, the Security & Compliance Lead (`@Health-watchers/security`) must:

1. Re-audit each row in Section 1 against `main` and update Status + Evidence links.
2. Verify that `npm run env:check` passes and that production deployment manifests (`helm/`, `k8s/`, `terraform/`) require all encryption keys.
3. Confirm backup and restore verification runs (`.github/workflows/backup-verify.yml`) have succeeded in the past 30 days.
4. Confirm annual key-rotation schedules for `FIELD_ENCRYPTION_KEY` (`FIELD_ENCRYPTION_KEY_VERSION` dual-read) and `AUDIT_ENCRYPTION_KEY`.
5. Update `Last Audited` and `Next Scheduled Review` at the top of this file and open tracking issues for any newly discovered gaps.
