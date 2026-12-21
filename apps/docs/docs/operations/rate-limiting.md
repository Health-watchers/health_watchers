---
title: Rate Limit Administration
description: "Inspects rate-limit tiers, metrics and violations, tests a key against the limits, and resets counters."
---

# Rate Limit Administration

Inspects rate-limit tiers, metrics and violations, tests a key against the limits, and resets counters.

| | |
|---|---|
| **Base path** | `/api/v2/rate-limits` |
| **Source** | [`apps/api/src/modules/rate-limiting/rate-limit-config.controller.ts`](https://github.com/Health-watchers/health_watchers/blob/main/apps/api/src/modules/rate-limiting/rate-limit-config.controller.ts) |

## Data model

- Counters are stored in Redis

### Redis key construction

Rate-limit keys are built from a fixed namespace prefix plus the scope and identifiers that apply to the request (clinic, role, and/or subject). To prevent key collisions and unintended cache eviction patterns, identifiers are **validated and encoded** before they are interpolated into a key:

- **Validation** — clinic and role identifiers must match the repository's identifier format (non-empty, bounded length, restricted character set). Requests carrying a malformed identifier are rejected before any Redis operation is attempted; they are never silently coerced into a key.
- **Encoding** — accepted identifiers are percent-encoded (with the delimiter characters escaped) so that values containing separators cannot forge or merge key segments. Two distinct identifiers can therefore never resolve to the same key.
- **Tenant isolation** — the clinic identifier is always part of the key for clinic-scoped limits, so counters for one clinic cannot be read, incremented, or reset through another clinic's context. Role-scoped keys are likewise namespaced by role and never shared across roles.
- **No PHI or secrets in keys** — keys contain only opaque identifiers and scope names. Patient names, contact details, tokens, and other sensitive values are never embedded in Redis keys, and key material is not written to logs.

## Key endpoints

| Method | Path | Roles |
|--------|------|-------|
| `GET` | `/api/v2/rate-limits/tiers` | `admin` |
| `GET` | `/api/v2/rate-limits/metrics` | `admin` |
| `GET` | `/api/v2/rate-limits/violations` | `admin` |
| `POST` | `/api/v2/rate-limits/check` | `admin` |
| `POST` | `/api/v2/rate-limits/reset` | `admin` |

## Operational notes

- **Inspecting keys** — when browsing Redis directly, expect keys under the module's namespace prefix with encoded identifier segments. Decode segments before comparing them with clinic or role identifiers from the database; a raw identifier containing reserved characters will not appear verbatim in the key.
- **Resetting counters** — prefer `POST /api/v2/rate-limits/reset` over manual `DEL`/`SCAN` operations. The endpoint applies the same validation and encoding as the limiter, so a reset always targets exactly the key the limiter uses. Hand-built key patterns risk missing encoded keys or, worse, matching keys belonging to another clinic.
- **Malformed identifiers** — a `400` from the check or reset endpoints indicates an identifier that failed validation. This is expected behavior and does not indicate a Redis outage.
- **Eviction patterns** — because keys are namespaced by clinic and role, a `SCAN`/`KEYS` pattern for one clinic will not match another clinic's counters. Avoid broad wildcard deletions; they can evict unrelated tenants' counters.

## Roles

Roles referenced by this module: `admin`.

- **Authenticated** means any signed-in user. Handlers still scope data to the caller's clinic (and to the caller's own records for `PATIENT` users).
- **Public** means the route has no session guard. It is either intentionally public or authenticated by other means, such as a signature, token, or API key.