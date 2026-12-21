/**
 * #1253 / #2035 — Webhook signature scheme (v1, timestamped) with replay protection.
 *
 * Outbound requests carry:
 *   X-Webhook-Timestamp: <unix seconds>
 *   X-Webhook-Signature-256: t=<unix seconds>,v1=<hex hmac-sha256>
 *   X-Webhook-Id: <delivery id>
 *
 * The signed string is `${timestamp}.${rawBody}`, so a captured request cannot
 * be replayed against a different body or outside the freshness window.
 *
 * To defend against replays *within* the freshness window and header spoofing,
 * callers can supply `timestampHeader`, `deliveryId`, and a `replayStore`
 * (in-memory TTL store or Redis-backed store).
 */

import crypto from 'crypto';
import { cache } from '@api/services/cache.service';

export const SIGNATURE_HEADER = 'x-webhook-signature';
export const SIGNATURE_256_HEADER = 'x-webhook-signature-256';
export const TIMESTAMP_HEADER = 'x-webhook-timestamp';
export const DELIVERY_ID_HEADER = 'x-webhook-id';
export const DEFAULT_TOLERANCE_SECONDS = 300;

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const HEADER_TIMESTAMP_REGEX = /^\d+$/;

export function hmac(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export interface SignedHeaders {
  [SIGNATURE_HEADER]: string;
  [TIMESTAMP_HEADER]: string;
}

/** Build the headers for an outbound delivery. */
export function buildSignatureHeaders(
  secret: string,
  rawBody: string,
  now: Date = new Date()
): SignedHeaders {
  const ts = Math.floor(now.getTime() / 1000);
  const signature = hmac(secret, `${ts}.${rawBody}`);
  return {
    [TIMESTAMP_HEADER]: String(ts),
    [SIGNATURE_HEADER]: `t=${ts},v1=${signature}`,
  };
}

const HEX_64_RE = /^[0-9a-f]{64}$/;

function safeEqualHex(a: string, b: string): boolean {
  if (!SHA256_HEX_REGEX.test(a) || !SHA256_HEX_REGEX.test(b)) {
    return false;
  }
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length !== bufB.length || bufA.length !== 32) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface SyncReplayStore {
  /** Atomically records `key` for `ttlSeconds`. Returns true if newly claimed, false if already seen. */
  claim(key: string, ttlSeconds: number, nowMs?: number): boolean;
}

export interface AsyncReplayStore {
  claim(key: string, ttlSeconds: number, nowMs?: number): Promise<boolean> | boolean;
}

/**
 * Bounded in-memory replay store with TTL expiration.
 * Prevents identical signatures or delivery IDs from being replayed within
 * the freshness window.
 */
export class InMemoryWebhookReplayStore implements SyncReplayStore {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000) {}

  claim(key: string, ttlSeconds: number, nowMs: number = Date.now()): boolean {
    this.pruneExpired(nowMs);

    const existingExpiry = this.seen.get(key);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      return false;
    }

    if (this.seen.size >= this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) {
        this.seen.delete(oldestKey);
      }
    }

    const ttlMs = Math.max(1, ttlSeconds) * 1000;
    this.seen.set(key, nowMs + ttlMs);
    return true;
  }

  has(key: string, nowMs: number = Date.now()): boolean {
    this.pruneExpired(nowMs);
    const expiry = this.seen.get(key);
    return expiry !== undefined && expiry > nowMs;
  }

  clear(): void {
    this.seen.clear();
  }

  get size(): number {
    return this.seen.size;
  }

  private pruneExpired(nowMs: number): void {
    for (const [k, expiresAt] of this.seen.entries()) {
      if (expiresAt <= nowMs) {
        this.seen.delete(k);
      }
    }
  }
}

/**
 * Redis-backed replay store (with automatic in-memory fallback when Redis
 * is unavailable).
 */
export class RedisWebhookReplayStore implements AsyncReplayStore {
  private readonly fallback = new InMemoryWebhookReplayStore();

  constructor(private readonly prefix = 'webhook-replay:') {}

  async claim(key: string, ttlSeconds: number, nowMs: number = Date.now()): Promise<boolean> {
    const ttl = Math.max(1, Math.ceil(ttlSeconds));
    const claimed = await cache.setIfAbsent(`${this.prefix}${key}`, '1', ttl);
    if (claimed === null) {
      return this.fallback.claim(key, ttl, nowMs);
    }
    return claimed;
  }
}

export interface VerifyResult {
  valid: boolean;
  reason?: 'malformed' | 'stale' | 'mismatch' | 'timestamp_mismatch' | 'replay';
}

export interface VerifySignatureOptions {
  toleranceSeconds?: number;
  maxFutureSkewSeconds?: number;
  now?: Date;
  /** Optional `X-Webhook-Timestamp` header to cross-check against `t=` in signature. */
  timestampHeader?: string;
  /** Optional `X-Webhook-Id` delivery identifier for cross-signature replay prevention. */
  deliveryId?: string;
  /** Synchronous replay store to reject duplicate valid deliveries within the window. */
  replayStore?: SyncReplayStore;
}

interface ParsedSignature {
  t: string;
  ts: number;
  v1: string;
}

function parseSignatureHeader(header: string | undefined): ParsedSignature | null {
  if (!header || typeof header !== 'string') return null;

  let t: string | undefined;
  let v1: string | undefined;

  for (const rawSegment of header.split(',')) {
    const segment = rawSegment.trim();
    if (!segment) return null;
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) return null;

    const key = segment.slice(0, eqIndex).trim();
    const val = segment.slice(eqIndex + 1).trim();
    if (!val) return null;

    if (key === 't') {
      if (t !== undefined) return null; // Reject duplicate timestamp tags
      t = val;
    } else if (key === 'v1') {
      if (v1 !== undefined) return null; // Reject duplicate v1 tags
      v1 = val;
    }
  }

  if (!t || !v1) return null;
  if (!POSITIVE_INT_REGEX.test(t) && t !== '0') return null;
  const ts = Number(t);
  if (!Number.isSafeInteger(ts) || ts <= 0) return null;
  if (!SHA256_HEX_REGEX.test(v1)) return null;

  return { t, ts, v1: v1.toLowerCase() };
}

function validateCoreSignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
  opts: Omit<VerifySignatureOptions, 'replayStore'>
): { ok: true; parsed: ParsedSignature; tolerance: number; nowMs: number } | { ok: false; result: VerifyResult } {
  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    return { ok: false, result: { valid: false, reason: 'malformed' } };
  }

  if (opts.timestampHeader !== undefined) {
    const tsHeader = opts.timestampHeader.trim();
    if (!HEADER_TIMESTAMP_REGEX.test(tsHeader)) {
      return { ok: false, result: { valid: false, reason: 'malformed' } };
    }
    if (tsHeader !== parsed.t) {
      return { ok: false, result: { valid: false, reason: 'timestamp_mismatch' } };
    }
  }

  const tolerance = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    return { ok: false, result: { valid: false, reason: 'malformed' } };
  }

  const nowMs = (opts.now ?? new Date()).getTime();
  const nowSec = Math.floor(nowMs / 1000);
  const delta = nowSec - parsed.ts;
  const maxFutureSkew = opts.maxFutureSkewSeconds ?? tolerance;

  if (delta > tolerance || -delta > maxFutureSkew) {
    return { ok: false, result: { valid: false, reason: 'stale' } };
  }

  const expected = hmac(secret, `${parsed.t}.${rawBody}`);
  if (!safeEqualHex(expected, parsed.v1)) {
    return { ok: false, result: { valid: false, reason: 'mismatch' } };
  }

  return { ok: true, parsed, tolerance, nowMs };
}

function buildReplayKeys(secret: string, parsed: ParsedSignature, deliveryId?: string): string[] {
  const secretScope = crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
  const keys = [`sig:${secretScope}:${parsed.t}:${parsed.v1}`];
  if (deliveryId && deliveryId.trim().length > 0) {
    keys.push(`del:${secretScope}:${deliveryId.trim()}`);
  }
  return keys;
}

/** Parse and verify a `t=…,v1=…` signature header against the raw body. */
export function verifySignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
  opts: VerifySignatureOptions = {}
): VerifyResult {
  const checked = validateCoreSignature(secret, rawBody, header, opts);
  if (!checked.ok) {
    return checked.result;
  }

  if (opts.replayStore) {
    const ttlSeconds = Math.max(1, Math.ceil(checked.tolerance));
    const keys = buildReplayKeys(secret, checked.parsed, opts.deliveryId);
    for (const key of keys) {
      if (!opts.replayStore.claim(key, ttlSeconds, checked.nowMs)) {
        return { valid: false, reason: 'replay' };
      }
    }
  }

  return { valid: true };
}

export interface VerifyHeadersOptions extends Omit<VerifySignatureOptions, 'replayStore' | 'timestampHeader' | 'deliveryId'> {
  replayStore?: AsyncReplayStore;
  /** Legacy bare-hex X-Webhook-Signature lacks timestamp/replay binding; disabled by default. */
  allowLegacy?: boolean;
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v[0];
      return v;
    }
  }
  return undefined;
}

/**
 * Unified verification helper for inbound webhook requests using standard
 * Health Watchers delivery headers (`X-Webhook-Signature-256`,
 * `X-Webhook-Timestamp`, `X-Webhook-Id`).
 */
export async function verifyWebhookDeliveryHeaders(
  secret: string,
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
  opts: VerifyHeadersOptions = {}
): Promise<VerifyResult> {
  const sig256 = readHeader(headers, SIGNATURE_256_HEADER);
  const legacyOrSig = readHeader(headers, SIGNATURE_HEADER);
  const timestampHeader = readHeader(headers, TIMESTAMP_HEADER);
  const deliveryId = readHeader(headers, DELIVERY_ID_HEADER);

  const timestampedHeader =
    sig256 ?? (legacyOrSig && legacyOrSig.includes('v1=') ? legacyOrSig : undefined);

  if (timestampedHeader) {
    const checked = validateCoreSignature(secret, rawBody, timestampedHeader, {
      ...opts,
      ...(timestampHeader !== undefined ? { timestampHeader } : {}),
      ...(deliveryId !== undefined ? { deliveryId } : {}),
    });
    if (!checked.ok) {
      return checked.result;
    }

    if (opts.replayStore) {
      const ttlSeconds = Math.max(1, Math.ceil(checked.tolerance));
      const keys = buildReplayKeys(secret, checked.parsed, deliveryId);
      for (const key of keys) {
        const claimed = await opts.replayStore.claim(key, ttlSeconds, checked.nowMs);
        if (!claimed) {
          return { valid: false, reason: 'replay' };
        }
      }
    }

    return { valid: true };
  }

  if (opts.allowLegacy && legacyOrSig) {
    return verifyLegacySignature(secret, rawBody, legacyOrSig)
      ? { valid: true }
      : { valid: false, reason: 'mismatch' };
  }

  return { valid: false, reason: 'malformed' };
}

/** Back-compat: bare hex HMAC of the body, no timestamp / replay protection. */
export function verifyLegacySignature(
  secret: string,
  rawBody: string,
  signature: string | undefined
): boolean {
  if (!signature) return false;
  return safeEqualHex(hmac(secret, rawBody), signature);
}
