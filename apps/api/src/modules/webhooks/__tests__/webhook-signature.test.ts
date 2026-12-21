import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  buildSignatureHeaders,
  verifySignature,
  verifyLegacySignature,
  verifyWebhookDeliveryHeaders,
  InMemoryWebhookReplayStore,
  hmac,
  SIGNATURE_HEADER,
  SIGNATURE_256_HEADER,
  TIMESTAMP_HEADER,
  DELIVERY_ID_HEADER,
} from '../webhook-signature';

interface SharedWebhookVector {
  name: string;
  description: string;
  scheme: 'v1' | 'legacy';
  secret: string;
  payload: string;
  header: string;
  now: number;
  toleranceSeconds: number;
  expectedValid: boolean;
  expectedReason: 'malformed' | 'stale' | 'mismatch' | null;
}

interface SharedWebhookVectorsFile {
  schemaVersion: number;
  scheme: string;
  defaultToleranceSeconds: number;
  vectors: SharedWebhookVector[];
}

const SECRET = 'whsec_test';
const BODY = JSON.stringify({ event: 'webhook.test', data: { n: 1 } });

describe('buildSignatureHeaders', () => {
  it('produces a t=,v1= signature over `${ts}.${body}`', () => {
    const now = new Date('2026-08-30T12:00:00Z');
    const headers = buildSignatureHeaders(SECRET, BODY, now);
    const ts = Math.floor(now.getTime() / 1000);

    expect(headers[TIMESTAMP_HEADER]).toBe(String(ts));
    expect(headers[SIGNATURE_HEADER]).toBe(`t=${ts},v1=${hmac(SECRET, `${ts}.${BODY}`)}`);
  });
});

describe('verifySignature', () => {
  it('accepts a freshly built signature', () => {
    const now = new Date();
    const headers = buildSignatureHeaders(SECRET, BODY, now);
    expect(verifySignature(SECRET, BODY, headers[SIGNATURE_HEADER], { now }).valid).toBe(true);
  });

  it('rejects a tampered body (replay against different payload)', () => {
    const now = new Date();
    const headers = buildSignatureHeaders(SECRET, BODY, now);
    const result = verifySignature(SECRET, '{"event":"evil"}', headers[SIGNATURE_HEADER], { now });
    expect(result).toEqual({ valid: false, reason: 'mismatch' });
  });

  it('rejects a signature outside the freshness window', () => {
    const signedAt = new Date('2026-08-30T12:00:00Z');
    const checkedAt = new Date('2026-08-30T12:10:00Z'); // +10 min > 5 min tolerance
    const headers = buildSignatureHeaders(SECRET, BODY, signedAt);
    const result = verifySignature(SECRET, BODY, headers[SIGNATURE_HEADER], { now: checkedAt });
    expect(result).toEqual({ valid: false, reason: 'stale' });
  });

  it('rejects a malformed header', () => {
    expect(verifySignature(SECRET, BODY, 'garbage').reason).toBe('malformed');
    expect(verifySignature(SECRET, BODY, undefined).reason).toBe('malformed');
  });

  it('rejects a wrong secret', () => {
    const now = new Date();
    const headers = buildSignatureHeaders(SECRET, BODY, now);
    expect(verifySignature('other', BODY, headers[SIGNATURE_HEADER], { now }).valid).toBe(false);
  });

  it('rejects replayed payloads within the freshness window when replayStore is enabled', () => {
    const now = new Date();
    const headers = buildSignatureHeaders(SECRET, BODY, now);
    const replayStore = new InMemoryWebhookReplayStore();

    const first = verifySignature(SECRET, BODY, headers[SIGNATURE_HEADER], {
      now,
      timestampHeader: headers[TIMESTAMP_HEADER],
      deliveryId: 'del-1',
      replayStore,
    });
    expect(first).toEqual({ valid: true });

    const replayed = verifySignature(SECRET, BODY, headers[SIGNATURE_HEADER], {
      now: new Date(now.getTime() + 10_000),
      timestampHeader: headers[TIMESTAMP_HEADER],
      deliveryId: 'del-1',
      replayStore,
    });
    expect(replayed).toEqual({ valid: false, reason: 'replay' });
  });

  it('rejects replayed deliveryId even when re-signed with a newer timestamp', () => {
    const t1 = new Date('2026-08-30T12:00:00Z');
    const t2 = new Date('2026-08-30T12:01:00Z');
    const replayStore = new InMemoryWebhookReplayStore();

    const h1 = buildSignatureHeaders(SECRET, BODY, t1);
    expect(
      verifySignature(SECRET, BODY, h1[SIGNATURE_HEADER], {
        now: t1,
        deliveryId: 'del-unique-1',
        replayStore,
      })
    ).toEqual({ valid: true });

    const h2 = buildSignatureHeaders(SECRET, BODY, t2);
    expect(
      verifySignature(SECRET, BODY, h2[SIGNATURE_HEADER], {
        now: t2,
        deliveryId: 'del-unique-1',
        replayStore,
      })
    ).toEqual({ valid: false, reason: 'replay' });
  });

  it('does not poison the replay store when a forged signature is submitted first', () => {
    const now = new Date();
    const headers = buildSignatureHeaders(SECRET, BODY, now);
    const replayStore = new InMemoryWebhookReplayStore();

    const forged = verifySignature(SECRET, '{"event":"tampered"}', headers[SIGNATURE_HEADER], {
      now,
      deliveryId: 'del-safe',
      replayStore,
    });
    expect(forged).toEqual({ valid: false, reason: 'mismatch' });

    const legitimate = verifySignature(SECRET, BODY, headers[SIGNATURE_HEADER], {
      now,
      deliveryId: 'del-safe',
      replayStore,
    });
    expect(legitimate).toEqual({ valid: true });
  });

  it('rejects mismatched X-Webhook-Timestamp header vs t= signature parameter', () => {
    const now = new Date('2026-08-30T12:00:00Z');
    const headers = buildSignatureHeaders(SECRET, BODY, now);
    const mismatchedTs = String(Math.floor(now.getTime() / 1000) + 5);

    const res = verifySignature(SECRET, BODY, headers[SIGNATURE_HEADER], {
      now,
      timestampHeader: mismatchedTs,
    });
    expect(res).toEqual({ valid: false, reason: 'timestamp_mismatch' });
  });

  it('rejects duplicate signature tags, zero timestamps, and non-hex v1 values', () => {
    const now = new Date();
    const ts = Math.floor(now.getTime() / 1000);
    const validHex = hmac(SECRET, `${ts}.${BODY}`);

    expect(verifySignature(SECRET, BODY, `t=${ts},t=${ts},v1=${validHex}`, { now }).reason).toBe(
      'malformed'
    );
    expect(verifySignature(SECRET, BODY, `t=${ts},v1=${validHex},v1=${validHex}`, { now }).reason).toBe(
      'malformed'
    );
    expect(verifySignature(SECRET, BODY, `t=0,v1=${validHex}`, { now }).reason).toBe('malformed');
    expect(
      verifySignature(SECRET, BODY, `t=${ts},v1=${'z'.repeat(64)}`, { now }).reason
    ).toBe('malformed');
  });

  it('allows replay store entries to expire after tolerance window elapses', () => {
    const t1 = new Date('2026-08-30T12:00:00Z');
    const replayStore = new InMemoryWebhookReplayStore();
    const h1 = buildSignatureHeaders(SECRET, BODY, t1);

    expect(
      verifySignature(SECRET, BODY, h1[SIGNATURE_HEADER], {
        now: t1,
        toleranceSeconds: 60,
        replayStore,
      }).valid
    ).toBe(true);

    const afterWindow = new Date(t1.getTime() + 61_000);
    const h2 = buildSignatureHeaders(SECRET, BODY, afterWindow);
    expect(
      verifySignature(SECRET, BODY, h2[SIGNATURE_HEADER], {
        now: afterWindow,
        toleranceSeconds: 60,
        replayStore,
      }).valid
    ).toBe(true);
  });
});

describe('verifyWebhookDeliveryHeaders', () => {
  it('verifies X-Webhook-Signature-256 with timestamp & delivery-id replay protection', async () => {
    const now = new Date();
    const signed = buildSignatureHeaders(SECRET, BODY, now);
    const replayStore = new InMemoryWebhookReplayStore();

    const headers = {
      [SIGNATURE_256_HEADER]: signed[SIGNATURE_HEADER],
      [TIMESTAMP_HEADER]: signed[TIMESTAMP_HEADER],
      [DELIVERY_ID_HEADER]: 'delivery-123',
    };

    expect(
      await verifyWebhookDeliveryHeaders(SECRET, BODY, headers, { now, replayStore })
    ).toEqual({ valid: true });

    expect(
      await verifyWebhookDeliveryHeaders(SECRET, BODY, headers, { now, replayStore })
    ).toEqual({ valid: false, reason: 'replay' });
  });

  it('rejects bare legacy X-Webhook-Signature unless allowLegacy is enabled', async () => {
    const legacySig = hmac(SECRET, BODY);
    expect(
      await verifyWebhookDeliveryHeaders(SECRET, BODY, { [SIGNATURE_HEADER]: legacySig })
    ).toEqual({ valid: false, reason: 'malformed' });

    expect(
      await verifyWebhookDeliveryHeaders(
        SECRET,
        BODY,
        { [SIGNATURE_HEADER]: legacySig },
        { allowLegacy: true }
      )
    ).toEqual({ valid: true });
  });
});

describe('verifyLegacySignature', () => {
  it('accepts a bare hex HMAC of the body', () => {
    const sig = crypto.createHmac('sha256', SECRET).update(BODY).digest('hex');
    expect(verifyLegacySignature(SECRET, BODY, sig)).toBe(true);
  });

  it('rejects a bad signature without throwing', () => {
    expect(verifyLegacySignature(SECRET, BODY, 'deadbeef')).toBe(false);
    expect(verifyLegacySignature(SECRET, BODY, undefined)).toBe(false);
  });
});

describe('shared SDK test vectors (sdks/test-vectors/webhooks.json)', () => {
  const vectorsPath = path.resolve(__dirname, '../../../../../../sdks/test-vectors/webhooks.json');
  const { vectors } = JSON.parse(fs.readFileSync(vectorsPath, 'utf8')) as SharedWebhookVectorsFile;

  const v1Vectors = vectors.filter((v) => v.scheme === 'v1');
  const legacyVectors = vectors.filter((v) => v.scheme === 'legacy');

  it.each(v1Vectors)('v1 vector: $name', (vector) => {
    const result = verifySignature(vector.secret, vector.payload, vector.header, {
      now: new Date(vector.now * 1000),
      toleranceSeconds: vector.toleranceSeconds,
    });
    expect(result.valid).toBe(vector.expectedValid);
    if (vector.expectedReason) {
      expect(result.reason).toBe(vector.expectedReason);
    } else {
      expect(result.reason).toBeUndefined();
    }
  });

  it.each(legacyVectors)('legacy vector: $name', (vector) => {
    expect(verifyLegacySignature(vector.secret, vector.payload, vector.header)).toBe(
      vector.expectedValid
    );
  });
});
