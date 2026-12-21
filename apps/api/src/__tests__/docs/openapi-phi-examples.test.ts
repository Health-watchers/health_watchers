/**
 * #2094 — Guard against PHI-shaped example values in the committed OpenAPI spec.
 *
 * At the time this test was written, no `example` value in docs/openapi.json
 * was plausibly PHI-shaped (no SSN-pattern value, no full-name + DOB pair).
 * This test exists so a future edit that introduces one fails CI instead of
 * shipping a real-looking identity/SSN into generated API docs.
 */
import fs from 'fs';
import path from 'path';

const SPEC_PATH = path.join(__dirname, '../../../docs/openapi.json');

const SSN_PATTERN = /^\d{3}-\d{2}-\d{4}$/;
// A bare two-capitalized-word string is the shape of a plausible real name
// (e.g. "Jane Doe") as opposed to a status/code string like "Invalid request".
const PLAUSIBLE_FULL_NAME_PATTERN = /^[A-Z][a-z]+ [A-Z][a-z]+$/;

function collectExampleStrings(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectExampleStrings(item, out);
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'example' && typeof value === 'string') {
        out.push(value);
      } else {
        collectExampleStrings(value, out);
      }
    }
  }
  return out;
}

describe('docs/openapi.json PHI-shaped example guard', () => {
  it('is valid, parseable JSON', () => {
    const raw = fs.readFileSync(SPEC_PATH, 'utf-8');
    // If this throws, docs/openapi.json is corrupted (e.g. an unresolved git
    // merge-conflict marker) — fix the file, not this test.
    expect(() => JSON.parse(raw)).not.toThrow();
  });

  it('contains no SSN-shaped example value', () => {
    const raw = fs.readFileSync(SPEC_PATH, 'utf-8');
    const spec = JSON.parse(raw);
    const examples = collectExampleStrings(spec);
    const ssnLike = examples.filter((v) => SSN_PATTERN.test(v));
    expect(ssnLike).toEqual([]);
  });

  it('contains no plausible-real-name-shaped example value', () => {
    const raw = fs.readFileSync(SPEC_PATH, 'utf-8');
    const spec = JSON.parse(raw);
    const examples = collectExampleStrings(spec);
    const nameLike = examples.filter((v) => PLAUSIBLE_FULL_NAME_PATTERN.test(v));
    expect(nameLike).toEqual([]);
  });
});
