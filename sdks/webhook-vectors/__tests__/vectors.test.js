'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const { render, VECTORS_FILE } = require('../generate');

const file = JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf8'));

test('vectors.json is up to date with generate.js', () => {
  assert.equal(fs.readFileSync(VECTORS_FILE, 'utf8'), render());
});

test('vector ids are unique and every vector has the full shape', () => {
  const ids = file.vectors.map((v) => v.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const v of file.vectors) {
    for (const key of ['id', 'description', 'secret', 'payload', 'signature']) {
      assert.equal(typeof v[key], 'string', `${v.id}.${key}`);
    }
    assert.equal(typeof v.valid, 'boolean', `${v.id}.valid`);
  }
});

test('valid vectors match an independent HMAC-SHA256 and are 64 lowercase hex chars', () => {
  const valid = file.vectors.filter((v) => v.valid);
  assert.ok(valid.length >= 5);
  for (const v of valid) {
    const expected = crypto.createHmac('sha256', v.secret).update(v.payload).digest('hex');
    assert.equal(v.signature, expected, v.id);
    assert.match(v.signature, /^[0-9a-f]{64}$/, v.id);
    assert.ok(v.secret.length > 0 && v.payload.length > 0, v.id);
  }
});

test('invalid vectors never accidentally carry the canonical signature', () => {
  for (const v of file.vectors.filter((x) => !x.valid)) {
    const expected = crypto.createHmac('sha256', v.secret).update(v.payload).digest('hex');
    const degenerate = v.secret === '' || v.payload === '';
    assert.ok(v.signature !== expected || degenerate, `${v.id} is marked invalid but verifies`);
  }
});

test('vectors contain no secrets or PHI-looking data', () => {
  const text = JSON.stringify(file);
  assert.doesNotMatch(text, /\b\d{3}-\d{2}-\d{4}\b/); // SSN-shaped
  assert.doesNotMatch(text, /[\w.+-]+@(?!example\.)[\w-]+\.\w+/); // real-looking email
  for (const v of file.vectors) assert.doesNotMatch(v.secret, /^(sk|rk|pk)_live_/);
});
