# PHI Handling Best Practices

Practical rules for handling Protected Health Information (PHI) in this codebase, and where the existing controls live. This complements the threat-model/policy content in [`SECURITY_POLICY.md`](./SECURITY_POLICY.md) and the implementation audit in [`HIPAA_COMPLIANCE_CHECKLIST.md`](./HIPAA_COMPLIANCE_CHECKLIST.md).

> **Important:** Health Watchers is **designed to support HIPAA compliance**, with several hardening items still in progress (see [`HIPAA_COMPLIANCE_CHECKLIST.md`](./HIPAA_COMPLIANCE_CHECKLIST.md)). Follow these rules on every PR and never assume an unverified control is enforced automatically.

---

## What counts as PHI here

Per [`apps/api/src/modules/patients/models/patient.model.ts`](../apps/api/src/modules/patients/models/patient.model.ts) (`PHI_FIELDS` / `INSURANCE_PHI_FIELDS`) and the audit/compliance modules, treat all of the following as PHI:

- **Field-encrypted today (`Patient` model):**
  - `contactNumber`, `address`, `dateOfBirth`, `nationalId` (with HMAC-SHA256 blind indexes for `contactNumber` and `nationalId`)
  - `insurance[].policyNumber`, `insurance[].groupNumber`, `insurance[].insuranceNumber` (blind-indexed)
- **Not yet field-encrypted at the application layer (still PHI — protect with clinic scoping, audit logging, and storage-layer encryption):**
  - `firstName`, `lastName`, `sex`, `allergies`, `medications`, `diagnoses`, `surgicalHistory`, `emergencyContacts`
  - Clinical content in `encounters` (SOAP notes, vitals, prescriptions), `labresults`, `consentforms`, `medicationhistories`, and `documents` (uploaded attachments — optional `DOCUMENT_ENCRYPTION_KEY`)

Treat all of the above as sensitive regardless of whether application-level field encryption is currently enabled on that field.

## Storage & Encryption

- **Patient model hooks:** Fields in `PHI_FIELDS` and `INSURANCE_PHI_FIELDS` are encrypted at rest with AES-256-GCM via [`apps/api/src/lib/encrypt.ts`](../apps/api/src/lib/encrypt.ts) (`encrypt()`/`decrypt()`/`blindIndex()`), applied transparently through Mongoose hooks on `patient.model.ts`.
- **Adding a new PHI field to `Patient`:** Add it to `PHI_FIELDS` (or `INSURANCE_PHI_FIELDS`) so it is covered automatically by the existing pre-save/update/post-find hooks.
- **Adding a new PHI-bearing collection:** Follow the `patient.model.ts` Mongoose hook pattern rather than encrypting ad hoc in controllers.
- **Known runtime gap:** `FIELD_ENCRYPTION_KEY` is currently optional in [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts) (tracked under #1859). Production deployments MUST inject a 64-char hex key via environment or AWS Secrets Manager (`AWS_SECRETS_MANAGER_SECRET_ID`).
- **Client / offline storage:** Never store unencrypted PHI in browser `localStorage`, IndexedDB, or mobile AsyncStorage. (Current offline caching in `apps/mobile/` and `apps/web/` is an open compliance gap tracked under #1859.)

## Logging & Error Tracking

- Never log a full `patient`, `encounter`, or `req.body` object — PHI in those objects will end up in log storage (see [`OBSERVABILITY.md`](./OBSERVABILITY.md#sensitive-data-redaction)).
- Log identifiers, not content: `logger.info({ patientId, encounterId }, 'Encounter closed')`, never SOAP notes or diagnoses.
- If a new request body field can carry PHI, add its path to `redact.paths` in [`apps/api/src/utils/logger.ts`](../apps/api/src/utils/logger.ts).
- Sentry's `beforeSend` hook ([`apps/api/src/instrument.ts`](../apps/api/src/instrument.ts)) strips known `PHI_KEYS` from error events; add any newly introduced PHI key names there as well.

## Display, Transmission & Tenant Isolation

- Free-text clinical fields (chief complaint, SOAP notes, appointment notes) must be HTML-sanitized before saving to prevent stored XSS.
- Every patient, encounter, and document query must enforce `clinicId` scoping and RBAC checks on the server — never rely on frontend filtering.
- All PHI in transit must use TLS; never introduce outbound webhooks or third-party HTTP calls that transmit PHI over plaintext HTTP.

## Audit Trail

Every read or mutation of PHI must be traceable:

- [`apps/api/src/middlewares/request-audit.middleware.ts`](../apps/api/src/middlewares/request-audit.middleware.ts) — logs PHI reads.
- [`apps/api/src/middlewares/mutation-audit.middleware.ts`](../apps/api/src/middlewares/mutation-audit.middleware.ts) — logs create/update/delete operations.

Both write to the `auditlogs` collection ([`apps/api/src/modules/audit/audit.model.ts`](../apps/api/src/modules/audit/audit.model.ts)), carrying `userId`, `clinicId`, `action`, `resourceType`/`resourceId`, and `requestId`. Any background job, queue consumer, or script that reads or mutates PHI outside the Express request cycle must write an explicit audit entry.

## Third-Party Services & External LLMs

Before sending any patient or clinical data to a third-party API or SDK (AI/LLM, voice transcription, email, SMS, error monitoring):

1. Confirm a signed Business Associate Agreement (BAA) is in place with the vendor (see [`BAA_TEMPLATE.md`](./BAA_TEMPLATE.md)), **or** de-identify the payload using [`packages/anonymize/`](../packages/anonymize/) before transmission.
2. Disable SDK request-body debug logging so payloads are not retained outside your control.
3. **Known gap:** External LLM calls in [`apps/api/src/lib/llm/index.ts`](../apps/api/src/lib/llm/index.ts) do not yet enforce a runtime BAA attestation gate (tracked under #1859). Do not enable `GEMINI_API_KEY` with live PHI unless a signed BAA covers the target Google Cloud / Vertex AI account.

## Quick PR Checklist

- [ ] New identifier/contact/insurance PHI fields added to `PHI_FIELDS` / `INSURANCE_PHI_FIELDS`
- [ ] All queries/mutations enforce server-side `clinicId` tenant isolation and RBAC
- [ ] New free-text fields HTML-sanitized before save
- [ ] No PHI passed to `logger.*` or thrown into error messages reaching Sentry
- [ ] New sensitive request-body fields added to `redact.paths` (`apps/api/src/utils/logger.ts`) and `PHI_KEYS` (`apps/api/src/instrument.ts`)
- [ ] Reads/mutations produce an `auditlogs` entry
- [ ] Any external API / LLM integration receiving PHI has a signed BAA or de-identifies data first
