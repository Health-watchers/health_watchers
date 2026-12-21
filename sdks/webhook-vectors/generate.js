#!/usr/bin/env node
'use strict';

/**
 * Builds `vectors.json`, the signed webhook payload vectors shared by the JavaScript,
 * Python and Java SDKs.
 *
 * Signatures are produced with the same algorithm as the API
 * (`generateWebhookSignature` in apps/api/src/modules/webhooks/webhook.service.ts):
 * lowercase hex of HMAC-SHA256(secret, rawBody).
 *
 * Every secret and payload below is fictional test data - never put real secrets or
 * patient data in this file.
 *
 *   node sdks/webhook-vectors/generate.js           # rewrite vectors.json
 *   node sdks/webhook-vectors/generate.js --check   # exit 1 if vectors.json is stale
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VECTORS_FILE = path.join(__dirname, 'vectors.json');

const SECRET = 'whsec_test_not_a_real_secret_0123456789';
const sign = (secret, payload) => crypto.createHmac('sha256', secret).update(payload).digest('hex');

const compact = JSON.stringify({
  id: 'evt_test_0001',
  event: 'payment.confirmed',
  data: { invoiceId: 'inv_test_0001', amount: '25.00', assetCode: 'XLM' },
});
const pretty = JSON.stringify(JSON.parse(compact), null, 2);
const unicode = JSON.stringify({
  id: 'evt_test_0002',
  event: 'appointment.created',
  data: { note: 'Zażółć gęślą jaźń — 日本語 — 🩺' },
});
const escaped = JSON.stringify({
  id: 'evt_test_0003',
  event: 'appointment.cancelled',
  data: { reason: 'line1\nline2\t"quoted" \\ slash' },
});
const large = JSON.stringify({
  id: 'evt_test_0004',
  event: 'payment.confirmed',
  data: { padding: 'x'.repeat(20000) },
});

const goodSig = sign(SECRET, compact);

/** @type {{id: string, description: string, secret: string, payload: string, signature: string, valid: boolean}[]} */
const cases = [
  ['valid-compact-json', 'Signature of a compact JSON body', SECRET, compact, goodSig, true],
  [
    'valid-pretty-json',
    'Whitespace is part of the signed bytes',
    SECRET,
    pretty,
    sign(SECRET, pretty),
    true,
  ],
  ['valid-unicode', 'Multi-byte UTF-8 payload', SECRET, unicode, sign(SECRET, unicode), true],
  [
    'valid-escapes',
    'Escaped control characters stay as received',
    SECRET,
    escaped,
    sign(SECRET, escaped),
    true,
  ],
  ['valid-large-payload', '20 KB payload', SECRET, large, sign(SECRET, large), true],
  [
    'valid-unicode-secret',
    'Secret containing non-ASCII characters (UTF-8 encoded)',
    'sécret-κλειδί-🔑',
    compact,
    sign('sécret-κλειδί-🔑', compact),
    true,
  ],
  [
    'valid-long-secret',
    'Secret longer than the SHA-256 block size (64 bytes)',
    'k'.repeat(200),
    compact,
    sign('k'.repeat(200), compact),
    true,
  ],
  [
    'invalid-wrong-secret',
    'Signed with a different secret',
    SECRET,
    compact,
    sign('other', compact),
    false,
  ],
  [
    'invalid-tampered-payload',
    'Body changed after signing',
    SECRET,
    compact.replace('25.00', '99.00'),
    goodSig,
    false,
  ],
  [
    'invalid-reserialized-payload',
    'Pretty-printed copy of a compact body',
    SECRET,
    pretty,
    goodSig,
    false,
  ],
  [
    'invalid-trailing-newline',
    'Extra newline appended to the body',
    SECRET,
    compact + '\n',
    goodSig,
    false,
  ],
  [
    'invalid-truncated-signature',
    'Signature cut short',
    SECRET,
    compact,
    goodSig.slice(0, 62),
    false,
  ],
  [
    'invalid-extended-signature',
    'Valid signature plus extra hex digits',
    SECRET,
    compact,
    goodSig + 'ab',
    false,
  ],
  [
    'invalid-odd-trailing-char',
    'Valid signature plus one hex digit',
    SECRET,
    compact,
    goodSig + 'a',
    false,
  ],
  [
    'invalid-trailing-garbage',
    'Valid signature plus non-hex characters',
    SECRET,
    compact,
    goodSig + 'zz',
    false,
  ],
  [
    'invalid-uppercase-signature',
    'Signatures are lowercase hex only',
    SECRET,
    compact,
    goodSig.toUpperCase(),
    false,
  ],
  [
    'invalid-whitespace-padded',
    'Header value must be used exactly as sent',
    SECRET,
    compact,
    ` ${goodSig} `,
    false,
  ],
  [
    'invalid-prefixed-signature',
    'Legacy header carries bare hex, no scheme prefix',
    SECRET,
    compact,
    `sha256=${goodSig}`,
    false,
  ],
  ['invalid-non-hex-signature', 'Right length, not hex', SECRET, compact, 'z'.repeat(64), false],
  ['invalid-empty-signature', 'Missing signature header', SECRET, compact, '', false],
  ['invalid-empty-secret', 'An empty secret never verifies', '', compact, sign('', compact), false],
  ['invalid-empty-payload', 'An empty body never verifies', SECRET, '', sign(SECRET, ''), false],
];

function buildVectors() {
  return {
    description:
      'Shared Health Watchers webhook signature vectors. signature = lowercase hex HMAC-SHA256(secret, raw body). All data is fictional.',
    algorithm: 'HMAC-SHA256',
    encoding: 'hex-lowercase',
    header: 'X-Webhook-Signature',
    vectors: cases.map(([id, description, secret, payload, signature, valid]) => ({
      id,
      description,
      secret,
      payload,
      signature,
      valid,
    })),
  };
}

function render() {
  return JSON.stringify(buildVectors(), null, 2) + '\n';
}

if (require.main === module) {
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(VECTORS_FILE) ? fs.readFileSync(VECTORS_FILE, 'utf8') : '';
    if (current !== render()) {
      process.stderr.write('vectors.json is stale: run `node sdks/webhook-vectors/generate.js`\n');
      process.exit(1);
    }
  } else {
    fs.writeFileSync(VECTORS_FILE, render());
  }
}

module.exports = { buildVectors, render, sign, VECTORS_FILE };
