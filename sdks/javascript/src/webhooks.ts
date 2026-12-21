import crypto from 'crypto';

/**
 * Verifies the `X-Webhook-Signature` header the Health Watchers API sends
 * with every webhook delivery.
 *
 * The API computes the signature as:
 *
 *   crypto.createHmac('sha256', secret).update(rawPayload).digest('hex')
 *
 * where `rawPayload` is the exact JSON string that was sent as the request
 * body (see `generateWebhookSignature` in
 * `apps/api/src/modules/webhooks/webhook.service.ts`). Recompute the same
 * digest here and compare it in constant time to avoid leaking timing
 * information about how much of the signature matched.
 *
 * IMPORTANT: pass the *raw* request body string (e.g. `req.rawBody` or the
 * unparsed text your framework gives you), not a re-serialized/parsed
 * object — re-serializing JSON can change key order/whitespace and cause
 * a false negative.
 *
 * @param secret    The webhook's signing secret, issued when the webhook was created.
 * @param payload   The raw request body string, exactly as received.
 * @param signature The value of the `X-Webhook-Signature` header.
 * @returns true if the signature is valid, false otherwise. Empty secrets/payloads, non-string
 * input and any signature that is not exactly 64 lowercase hex characters are rejected.
 * Behavior is identical across the JS, Python and Java SDKs (see `sdks/webhook-vectors`).
 */
export function verifyWebhookSignature(
  secret: string,
  payload: string,
  signature: string
): boolean {
  if (typeof secret !== 'string' || typeof payload !== 'string' || typeof signature !== 'string') {
    return false;
  }
  if (!secret || !payload || !signature) return false;

  // The API always sends exactly 64 lowercase hex characters. Validate that strictly *before*
  // decoding: Buffer.from(x, 'hex') silently stops at the first invalid character, so
  // "<valid-signature>zz" or an odd trailing digit would otherwise decode to the valid bytes.
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;

  const expected = crypto.createHmac('sha256', secret).update(payload).digest();
  const actual = Buffer.from(signature, 'hex');

  return crypto.timingSafeEqual(expected, actual);
}
