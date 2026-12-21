import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  verifyLegacyWebhookSignature,
  verifyWebhookSignature,
  verifyWebhookSignatureV1,
} from '../webhooks';

interface WebhookVector {
  name: string;
  description: string;
  scheme: 'v1' | 'legacy';
  secret: string;
  payload: string;
  header: string;
  now: number;
  toleranceSeconds: number;
  expectedValid: boolean;
  expectedReason: string | null;
}

interface WebhookVectorsFile {
  schemaVersion: number;
  scheme: string;
  defaultToleranceSeconds: number;
  vectors: WebhookVector[];
}

const vectorsPath = path.resolve(__dirname, '../../../test-vectors/webhooks.json');
const { vectors } = JSON.parse(fs.readFileSync(vectorsPath, 'utf8')) as WebhookVectorsFile;

describe('webhook signature verification (shared test vectors)', () => {
  const v1Vectors = vectors.filter((v) => v.scheme === 'v1');
  const legacyVectors = vectors.filter((v) => v.scheme === 'legacy');

  describe('v1 timestamped scheme (X-Webhook-Signature-256)', () => {
    for (const vector of v1Vectors) {
      it(`${vector.name}: ${vector.description}`, () => {
        const resultV1 = verifyWebhookSignatureV1(vector.secret, vector.payload, vector.header, {
          now: vector.now,
          toleranceSeconds: vector.toleranceSeconds,
        });
        expect(resultV1).toBe(vector.expectedValid);

        const resultUnified = verifyWebhookSignature(vector.secret, vector.payload, vector.header, {
          now: vector.now,
          toleranceSeconds: vector.toleranceSeconds,
        });
        expect(resultUnified).toBe(vector.expectedValid);
      });
    }
  });

  describe('legacy bare-hex scheme (X-Webhook-Signature)', () => {
    for (const vector of legacyVectors) {
      it(`${vector.name}: ${vector.description}`, () => {
        expect(verifyLegacyWebhookSignature(vector.secret, vector.payload, vector.header)).toBe(
          vector.expectedValid
        );
        expect(verifyWebhookSignature(vector.secret, vector.payload, vector.header)).toBe(
          vector.expectedValid
        );
      });
    }
  });
});
