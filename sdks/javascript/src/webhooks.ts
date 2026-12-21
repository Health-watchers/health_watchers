import crypto from 'crypto';

/** Default replay-protection freshness window in seconds (5 minutes). */
export const DEFAULT_TOLERANCE_SECONDS = 300;

export interface VerifyWebhookSignatureOptions {
  /** Maximum allowed clock drift / age in seconds (default: 300). */
  toleranceSeconds?: number;
  /** Reference time as a Date or Unix timestamp in seconds (default: now). */
  now?: Date | number;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;
const DIGITS_RE = /^\d+$/;

function computeHmacSha256Hex(secret: string, message: string): string {
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function safeEqualHex(expectedHex: string, actualHex: string): boolean {
  if (!HEX_64_RE.test(actualHex) || expectedHex.length !== actualHex.length) {
    return false;
  }

  const expectedBuffer = Buffer.from(expectedHex, 'hex');
  const actualBuffer = Buffer.from(actualHex, 'hex');

  // crypto.timingSafeEqual throws if the buffers differ in length, so guard
  // that first — a length mismatch just means "not equal", not an error.
  if (expectedBuffer.length !== actualBuffer.length) return false;

  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function resolveNowSeconds(now?: Date | number): number {
  if (typeof now === 'number') return Math.floor(now);
  if (now instanceof Date) return Math.floor(now.getTime() / 1000);
  return Math.floor(Date.now() / 1000);
}

/**
 * Verifies the `X-Webhook-Signature-256` header (`t=<unix_seconds>,v1=<hex_hmac_sha256>`)
 * using constant-time comparison and replay-window enforcement.
 *
 * The signed payload is `${t}.${rawPayload}` where `rawPayload` is the exact
 * raw UTF-8 request body string received on the wire.
 */
export function verifyWebhookSignatureV1(
  secret: string,
  payload: string,
  header: string,
  options: VerifyWebhookSignatureOptions = {}
): boolean {
  if (!secret || !payload || !header) return false;

  const parts: Record<string, string> = {};
  for (const segment of header.split(',')) {
    const trimmed = segment.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    parts[key] = value;
  }

  const timestampStr = parts.t;
  const v1 = parts.v1;
  if (!timestampStr || !v1 || !DIGITS_RE.test(timestampStr)) {
    return false;
  }

  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const nowSeconds = resolveNowSeconds(options.now);
  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return false;
  }

  const expected = computeHmacSha256Hex(secret, `${timestampStr}.${payload}`);
  return safeEqualHex(expected, v1);
}

/**
 * Verifies the legacy bare-hex `X-Webhook-Signature` header (body-only HMAC-SHA256,
 * without timestamp / replay protection). Prefer `verifyWebhookSignatureV1` with
 * `X-Webhook-Signature-256` for all new integrations.
 */
export function verifyLegacyWebhookSignature(
  secret: string,
  payload: string,
  signature: string
): boolean {
  if (!secret || !payload || !signature) return false;

  const expected = computeHmacSha256Hex(secret, payload);
  return safeEqualHex(expected, signature);
}

/**
 * Verifies the webhook signature header sent by the Health Watchers API.
 *
 * Supports both:
 * - Current timestamped scheme (`X-Webhook-Signature-256`: `t=<unix>,v1=<hex>`)
 *   with replay-window validation (default 300 seconds) and constant-time comparison.
 * - Legacy bare-hex scheme (`X-Webhook-Signature`: `<64-char hex>`) for backwards
 *   compatibility with older receivers.
 *
 * IMPORTANT: pass the *raw* request body string (e.g. `req.rawBody` or the
 * unparsed text your framework gives you), not a re-serialized/parsed
 * object — re-serializing JSON can change key order/whitespace and cause
 * a false negative.
 *
 * @param secret    The webhook's signing secret, issued when the webhook was created.
 * @param payload   The raw request body string, exactly as received.
 * @param signature The value of the `X-Webhook-Signature-256` (preferred) or `X-Webhook-Signature` header.
 * @param options   Optional timestamp tolerance and reference clock for v1 verification.
 * @returns true if the signature is valid, false otherwise (including on any malformed input).
 */
export function verifyWebhookSignature(
  secret: string,
  payload: string,
  signature: string,
  options: VerifyWebhookSignatureOptions = {}
): boolean {
  if (!secret || !payload || !signature) return false;

  if (signature.includes('=') || signature.includes(',')) {
    return verifyWebhookSignatureV1(secret, payload, signature, options);
  }

  return verifyLegacyWebhookSignature(secret, payload, signature);
}
