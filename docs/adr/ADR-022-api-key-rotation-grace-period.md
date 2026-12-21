# ADR-022: API Key Rotation Grace Period (Dual-Key Overlap)

- **Status:** Accepted
- **Date:** 2026-12-18
- **Deciders:** Security & Platform Engineering
- **Related:** Pentest Finding `FIND-007`, Issue `#1852`, Issue `#1667`

---

## Context

`docs/PENTEST_FINDINGS.md` recorded **FIND-007** (*API Key Rotation Grace Period*), noting that API key rotation lacked a product-level policy deciding between:

1. **Dual-key overlap** (superseded secret remains valid for a bounded grace period while integrators roll the new secret), or
2. **Hard cutover** (superseded secret is invalidated immediately upon rotation).

API keys authenticate clinical integrators (FHIR endpoints, laboratory systems, EHR sync jobs). Without a defined rotation policy, integrators either delay rotating credentials out of fear of production outages, or suffer downtime when rotating keys across distributed worker fleets. Conversely, during a suspected key compromise, administrators must be able to invalidate the old secret immediately.

---

## Decision

We adopt **dual-key overlap with a configurable grace period and explicit immediate-cutover override**:

1. **Default Grace Window — 24 hours**:
   - `POST /api/v1/api-keys/:id/rotate` accepts an optional `gracePeriodHours` field (validated by `rotateApiKeyBody` in `apps/api/src/modules/api-keys/api-keys.schema.ts`).
   - When omitted, `gracePeriodHours` defaults to `DEFAULT_ROTATION_GRACE_HOURS = 24`.
   - Maximum allowed grace window is `MAX_ROTATION_GRACE_HOURS = 168` (7 days).
   - Passing `gracePeriodHours: 0` performs an **immediate hard cutover** (for emergency compromise response), clearing `previousKeyHash` and `previousKeyExpiresAt` atomically.
   - Explicit key revocation (`DELETE /api/v1/api-keys/:id`) immediately invalidates **both** the current key and any previous key in a grace window.

2. **Atomic Dual-Key Storage**:
   - Rotation uses a MongoDB aggregation-pipeline update to atomically copy `$keyHash` to `previousKeyHash`, store `previousKeyExpiresAt`, write the new `keyHash` and `prefix`, and increment `rotationCount`.
   - Neither raw key is ever stored in plaintext or logged.

3. **Grace-Window Detection, Headers, and HIPAA Audit Logging**:
   - `authenticateApiKey` (`apps/api/src/middlewares/api-key.middleware.ts`) matches either `keyHash` or `previousKeyHash`.
   - When authenticated via `previousKeyHash` before `previousKeyExpiresAt`:
     - Request proceeds with `req.apiKey.viaPreviousKey = true`.
     - Response includes `X-Api-Key-Rotated: true` and `X-Api-Key-Grace-Expires-At: <ISO-8601>` so integrators and observability tools detect stale credentials immediately.
     - An immutable HIPAA audit record is written (`action: 'API_KEY_GRACE_USE'`, `outcome: 'SUCCESS'`, recording `apiKeyId`, `clinicId`, `prefix`, `previousKeyExpiresAt`, `endpoint`, `method`, and request IP/user-agent — never the raw key or hash).
   - When authenticated via `previousKeyHash` **after** `previousKeyExpiresAt`:
     - Request is rejected with `401 Unauthorized`.
     - An audit record is written (`action: 'API_KEY_GRACE_EXPIRED'`, `outcome: 'FAILURE'`).

4. **API Key Manager UI Visibility**:
   - `apps/web/src/components/settings/ApiKeyManager.tsx` exposes a **Rotate** action with selectable grace windows (`24h` default, `1h`, `72h`, `0h` immediate cutover).
   - Keys currently in a rotation grace window display a visible amber status indicator showing the exact expiry timestamp of the superseded key.

---

## Alternatives Considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **Hard cutover only (0h)** | Zero window for old secret reuse | Causes outages for multi-replica integrators; discourages routine rotation | Rejected as default; kept available via `gracePeriodHours: 0` for incidents |
| **Dual-key overlap (24h default, configurable 0–168h)** | Zero-downtime routine rotation; emergency hard cutover still supported; full audit trail during overlap | Brief bounded window where two secrets are valid (mitigated by audit logging, headers, and explicit revocation) | **Accepted** |
| **Unbounded multiple active keys per integration** | Flexible migration | Increases secret sprawl and complicates revocation | Rejected |

---

## Consequences

### Positive
- Integrators can perform zero-downtime secret rotation across rolling deployments.
- Security teams can still perform instant invalidation via `gracePeriodHours: 0` or `DELETE /api/v1/api-keys/:id`.
- HIPAA §164.312(b) audit controls capture every request made with a superseded key during the overlap window.
- Closes penetration test finding **FIND-007**.

### Negative / Trade-offs
- Slightly more complex authentication lookup (`$or: [{ keyHash }, { previousKeyHash }]`) and an extra sparse index on `previousKeyExpiresAt`.
- Additional audit log volume during active rotation windows (bounded to at most 7 days per rotation).

---

## References
- `apps/api/src/middlewares/api-key.middleware.ts`
- `apps/api/src/modules/api-keys/api-keys.controller.ts`
- `apps/api/src/modules/api-keys/models/api-key.model.ts`
- `apps/api/src/modules/audit/audit.model.ts`
- `apps/web/src/components/settings/ApiKeyManager.tsx`
- `docs/PENTEST_FINDINGS.md` (`FIND-007`)
- `docs/PENTEST_REMEDIATION.md` (`FIND-007`)
