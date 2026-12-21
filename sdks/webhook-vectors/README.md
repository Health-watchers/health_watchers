# Webhook verification vectors

`vectors.json` is the single source of truth for webhook signature verification across the
JavaScript, Python and Java SDKs. Each SDK runs the same file in its own test suite, so a
change in one language that diverges from the others fails CI.

## Contract

The API signs every delivery with
`X-Webhook-Signature = lowercase-hex( HMAC-SHA256(secret, rawBody) )`
(`generateWebhookSignature` in `apps/api/src/modules/webhooks/webhook.service.ts`).
A verifier returns `true` only when **all** of these hold, and never throws:

1. `secret`, `payload` and `signature` are non-empty strings.
2. `signature` is exactly 64 characters of `[0-9a-f]` (no uppercase, whitespace, `sha256=`
   prefix or trailing characters).
3. It equals the HMAC of the **raw** body bytes (UTF-8), compared in constant time.

## Format

```json
{
  "vectors": [
    { "id": "valid-compact-json", "description": "...", "secret": "...", "payload": "...", "signature": "...", "valid": true }
  ]
}
```

All secrets and payloads are fictional. Never add real secrets or patient data.

## Where each SDK runs them

| SDK        | Test                                                                       | Command                                  |
| ---------- | -------------------------------------------------------------------------- | ---------------------------------------- |
| JavaScript | `sdks/javascript/src/__tests__/webhooks.vectors.test.ts`                   | `npm test --workspace=@health-watchers/sdk` |
| Python     | `sdks/python/tests/test_webhook_vectors.py`                                | `cd sdks/python && python -m pytest`     |
| Java       | `sdks/java/src/test/java/.../WebhookVerifierVectorsTest.java`              | `cd sdks/java && mvn test`               |
| Vectors    | `sdks/webhook-vectors/__tests__/vectors.test.js` (freshness + integrity)   | `node --test sdks/webhook-vectors/__tests__/vectors.test.js` |

## Adding or changing a vector

Edit the `cases` list in `generate.js`, run `node sdks/webhook-vectors/generate.js`, and
commit `vectors.json`. The freshness test fails if the two drift apart.
