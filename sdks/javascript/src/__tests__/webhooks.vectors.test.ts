import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '../webhooks';

interface Vector {
  id: string;
  description: string;
  secret: string;
  payload: string;
  signature: string;
  valid: boolean;
}

// Shared with the Python and Java SDK test suites (sdks/webhook-vectors/README.md).
const { vectors } = JSON.parse(
  readFileSync(join(__dirname, '../../../webhook-vectors/vectors.json'), 'utf8')
) as { vectors: Vector[] };

describe('verifyWebhookSignature shared cross-SDK vectors', () => {
  it('loads the shared vector set', () => {
    expect(vectors.length).toBeGreaterThan(0);
    expect(vectors.some((v) => v.valid)).toBe(true);
    expect(vectors.some((v) => !v.valid)).toBe(true);
  });

  for (const vector of vectors) {
    it(`${vector.id}: ${vector.description}`, () => {
      expect(verifyWebhookSignature(vector.secret, vector.payload, vector.signature)).toBe(
        vector.valid
      );
    });
  }

  it('returns false instead of throwing for non-string input', () => {
    expect(verifyWebhookSignature(undefined as never, 'x', 'y')).toBe(false);
    expect(verifyWebhookSignature('s', null as never, 'y')).toBe(false);
    expect(verifyWebhookSignature('s', 'x', undefined as never)).toBe(false);
  });
});
