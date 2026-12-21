# Rate Limiting

All rate limits are enforced per the table below. In production, limits are shared across all API instances via **Redis**. Without `REDIS_URL`, limits are per-process only — not suitable for multi-replica deployments.

---

## Limit Table

| Limiter | Endpoint(s) | Limit | Window | Key |
|---------|-------------|-------|--------|-----|
| `auth` | `POST /auth/login`, `/auth/register`, `/auth/*` | 5 req | 15 min | IP |
| `forgot-password` | `POST /auth/forgot-password` | 3 req | 1 hour | IP |
| `general` | All other `/api/v1/*` and `/api/v2/*` routes | 300 req | 15 min | IP |
| `ai` | `POST /ai/*` | 20 req | 1 min | Clinic ID |
| `payment` | `POST /payments/*`, `/pre-auth/*` | 20 req | 1 min | Clinic ID |
| `bulk-export` | `GET /exports/*` | 5 req | 1 hour | User ID |
| `patient-search` | `GET /patients/search` | 100 req | 1 min | User ID |
| `report-generation` | `POST /reports` | 10 req | 1 hour | User ID |

---

## Response Headers

Every response from a rate-limited endpoint includes standard RateLimit headers:

```http
RateLimit-Limit: 300
RateLimit-Remaining: 247
RateLimit-Reset: 1700001000
```

When the limit is exceeded, the response is `HTTP 429` and includes `Retry-After`:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 900
Content-Type: application/json

{
  "error": "TooManyRequests",
  "message": "Too many requests. Try again in 15 minutes."
}
```

---

## Key Strategies

- **IP-keyed** (`auth`, `forgot-password`, `general`): based on `req.ip`. When running behind NGINX or a load balancer, set `TRUST_PROXY=1` so the real client IP is used instead of the proxy IP.
- **Clinic-keyed** (`ai`, `payment`): based on `req.user.clinicId` from the JWT. This means all staff at the same clinic share the quota.
- **User-keyed** (`bulk-export`, `patient-search`, `report-generation`): based on `req.user.userId`.

### Key Format and Namespacing

All Redis keys are built by a single helper so that no caller can inject separators or
wildcards into a key. The format is:

```
rl:{limiter}:{scope}:{encodedIdentifier}
```

| Segment | Description |
|---------|-------------|
| `rl` | Fixed namespace prefix. Bump this prefix (e.g. `rl2`) if the key layout ever changes in a non-backwards-compatible way. |
| `limiter` | One of the limiter names from the table above (`auth`, `general`, `ai`, `payment`, `bulk-export`, `patient-search`, `report-generation`, `forgot-password`). |
| `scope` | The identifier kind: `ip`, `clinic`, or `user`. |
| `encodedIdentifier` | The validated identifier, percent-encoded (see below). |

Examples:

```
rl:auth:ip:203.0.113.7
rl:ai:clinic:clinic_01HZX9
rl:patient-search:user:user_01HZY2
```

### Identifier Validation

Identifiers are validated **before** they are used to build a key. A value is accepted only if:

- It is a non-empty string (after trimming surrounding whitespace).
- Its length is within the allowed bounds (1–128 characters).
- It matches `^[A-Za-z0-9._:@-]+$` — i.e. only alphanumerics and the characters
  `.`, `_`, `:`, `@`, `-` are permitted. This covers UUIDs, ULIDs, CUIDs, and
  namespaced IDs such as `clinic_01HZX9` or `user:1234`.

Anything else — including `*`, `?`, `[`, `]`, `{`, `}`, whitespace, control
characters, path separators, or values longer than 128 characters — is rejected.

### Safe Encoding

Even after validation, the identifier is passed through `encodeURIComponent`
before being concatenated into the key. This guarantees that:

- A `:` inside an identifier (e.g. `user:1234`) can never be confused with the
  `:` separators used by the key format, so two different `(scope, identifier)`
  pairs can never produce the same key.
- No identifier can introduce a Redis glob pattern (`*`, `?`, `[...]`) that would
  cause `SCAN`/`KEYS`-based eviction or inspection to match unrelated keys.

### Tenant Isolation

Clinic-scoped keys always include the `clinic` scope segment and the clinic ID
from the verified JWT (`req.user.clinicId`). The limiter never falls back to an
IP- or user-scoped key when the clinic ID is missing — a request without a
valid clinic ID is rejected by the auth middleware before it reaches the
limiter. Because the scope segment is part of the key, a clinic ID can never
collide with a user ID or an IP address, and one tenant's counters can never be
read or incremented by another tenant.

### Malformed Identifiers

If an identifier fails validation (missing, empty, too long, or containing
disallowed characters), the limiter **fails closed**:

- The request is rejected with `HTTP 400` (`InvalidIdentifier`) rather than
  falling back to a shared or default bucket. Falling back would let a caller
  with a malformed token consume another tenant's quota or bypass the limit
  entirely.
- A `WARN` log entry is emitted with the limiter name and the reason for
  rejection. The raw identifier is **not** logged (it may contain PHI or
  internal identifiers); only its length and the failing rule are recorded.
- No Redis key is created or incremented for the rejected request.

### Migration Note

Keys written by earlier versions of the limiter (without the `rl:` prefix and
scope segment) are not read by the hardened helper. On deploy, existing
counters are effectively reset once; this is expected and self-heals within a
single window. No data migration is required.

---

## Per-Tier Limits (Advanced)

Premium and Enterprise subscribers have elevated limits managed by the advanced rate-limiting service. The tier is resolved from the clinic's active subscription:

| Tier | General limit | AI limit | Payment limit |
|------|--------------|----------|---------------|
| `free` | 100 / 15 min | 5 / min | 5 / min |
| `basic` | 300 / 15 min | 20 / min | 20 / min |
| `premium` | 1000 / 15 min | 60 / min | 60 / min |

---

## Redis Configuration

```env
# Required for distributed (multi-replica) rate limiting
REDIS_URL=redis://localhost:6379
```

Without `REDIS_URL`:
- Limits reset on pod restart
- Each replica tracks counts independently — effectively multiplying the allowed request rate by the replica count
- A `WARN` log is emitted at startup

---

## Handling 429 in Client Code

```javascript
async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);

  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get('Retry-After') ?? '60', 10);
    console.warn(`Rate limited. Retrying in ${retryAfter}s`);
    await new Promise(r => setTimeout(r, retryAfter * 1000));
    return apiFetch(url, options); // single retry
  }

  return res;
}
```

For high-throughput integrations, implement **exponential back-off** with jitter instead of a fixed retry delay.

---

## Prometheus Metric

The API exposes a `rate_limit_hits_total` counter labelled by `limiter` and `method`:

```
rate_limit_hits_total{limiter="auth",method="POST"} 12
rate_limit_hits_total{limiter="general",method="GET"} 3
```

Scrape at `GET /metrics` (internal; not exposed publicly).
