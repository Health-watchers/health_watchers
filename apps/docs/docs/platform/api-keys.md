---
title: API Keys
description: "Machine credentials for integrations such as FHIR clients."
---

# API Keys

Machine credentials for integrations such as FHIR clients. Admins can create, scope, rotate and revoke keys, and see usage analytics.

| | |
|---|---|
| **Base path** | `/api/v1/api-keys` |
| **Source** | [`apps/api/src/modules/api-keys/api-keys.routes.ts`](https://github.com/Health-watchers/health_watchers/blob/main/apps/api/src/modules/api-keys/api-keys.routes.ts) |

## Data model

- ApiKey (`models/api-key.model.ts`): hashed key, scopes, expiry
- ApiKeyUsage (`models/api-key-usage.model.ts`)

## Key endpoints

| Method | Path | Roles |
|--------|------|-------|
| `POST` | `/api/v1/api-keys` | `CLINIC_ADMIN`, `SUPER_ADMIN` |
| `GET` | `/api/v1/api-keys` | `CLINIC_ADMIN`, `SUPER_ADMIN` |
| `PATCH` | `/api/v1/api-keys/:id` | `CLINIC_ADMIN`, `SUPER_ADMIN` |
| `POST` | `/api/v1/api-keys/:id/rotate` | `CLINIC_ADMIN`, `SUPER_ADMIN` |
| `DELETE` | `/api/v1/api-keys/:id` | `CLINIC_ADMIN`, `SUPER_ADMIN` |
| `GET` | `/api/v1/api-keys/:id/usage` | `CLINIC_ADMIN`, `SUPER_ADMIN` |
| `GET` | `/api/v1/api-keys/:id/analytics` | `CLINIC_ADMIN`, `SUPER_ADMIN` |

## Scope semantics

API keys carry an explicit list of scopes. Scope checks are enforced per endpoint and per resource group:

- **Legacy broad scopes** (for example, a wildcard or legacy read/write scope) are limited to the resource group they were issued for. They no longer grant access to endpoints outside that group, including newly added endpoints.
- **Newly added endpoints** require an explicit scope matching the endpoint's resource group. A key without that explicit scope is rejected with `403`, even if it holds a broad legacy scope.
- **Malformed scopes** (unknown scope names, empty entries, or values that do not match the supported scope format) are rejected at key creation and update time with `400`; keys are never stored with invalid scopes.
- Scope checks are evaluated before any data access, and all key operations remain scoped to the owning clinic.

## Roles

Roles referenced by this module: `CLINIC_ADMIN`, `SUPER_ADMIN`.

- **Authenticated** means any signed-in user. Handlers still scope data to the caller's clinic (and to the caller's own records for `PATIENT` users).
- **Public** means the route has no session guard. It is either intentionally public or authenticated by other means, such as a signature, token, or API key.

## Related

- [FHIR R4](/platform/fhir)
