import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { getDynamicEnvVar } from '@api/config/env';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;

/**
 * Resolves the active encryption key and builds a map of all versioned keys for
 * decryption during key rotation.
 *
 * Key management:
 *   - Set FIELD_ENCRYPTION_KEY to the current (latest) key (64-char hex).
 *   - Set FIELD_ENCRYPTION_KEY_VERSION to the numeric version of that key (default: 1).
 *   - During rotation, keep the old key accessible via a versioned env var:
 *       FIELD_ENCRYPTION_KEY_V<n>=<64-char hex>
 *     e.g. FIELD_ENCRYPTION_KEY_V1=<old key>  while FIELD_ENCRYPTION_KEY=<new key>
 *   - Encrypted values are prefixed with `v<n>:` so the correct key can be
 *     selected at decrypt time.
 *
 * The key is hydrated at bootstrap from AWS Secrets Manager (see
 * `lib/secrets-manager.ts`) when it is not already injected by the
 * environment (k8s ExternalSecrets / Helm / Terraform).
 */

function getCurrentVersion(): number {
  return parseInt(getDynamicEnvVar('FIELD_ENCRYPTION_KEY_VERSION') ?? '1', 10);
}

function getCurrentKey(): Buffer {
  const hex = getDynamicEnvVar('FIELD_ENCRYPTION_KEY') ?? '';
  if (hex.length !== 64)
    throw new Error('FIELD_ENCRYPTION_KEY must be a 64-char hex string (32 bytes)');
  return Buffer.from(hex, 'hex');
}

function getKeyForVersion(version: number): Buffer {
  if (version === getCurrentVersion()) return getCurrentKey();

  const envVar = `FIELD_ENCRYPTION_KEY_V${version}`;
  const hex = getDynamicEnvVar(envVar) ?? '';
  if (hex.length !== 64)
    throw new Error(`${envVar} must be a 64-char hex string (32 bytes) for key rotation`);
  return Buffer.from(hex, 'hex');
}

/**
 * Encrypts plaintext with the current key.
 * Returns `v<version>:iv:ciphertext:tag` as a colon-delimited hex string.
 */
export function encrypt(plaintext: string): string {
  const version = getCurrentVersion();
  const key = getCurrentKey();
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${version}:${iv.toString('hex')}:${ct.toString('hex')}:${tag.toString('hex')}`;
}

/**
 * Decrypts a value produced by `encrypt`.
 * Accepts both the versioned `v<n>:iv:ct:tag` format and the legacy `iv:ct:tag` format.
 * Returns the input unchanged if it does not look like an encrypted value.
 */
export function decrypt(encoded: string): string {
  if (!encoded) return encoded;

  let version = getCurrentVersion();
  let rest = encoded;

  const versionMatch = encoded.match(/^v(\d+):/);
  if (versionMatch) {
    version = parseInt(versionMatch[1], 10);
    rest = encoded.slice(versionMatch[0].length);
  }

  const parts = rest.split(':');
  if (parts.length !== 3) return encoded; // not encrypted — return as-is

  const [ivHex, ctHex, tagHex] = parts;

  // Only treat a value as encrypted when all parts are valid hex of the
  // expected lengths (iv = 12 bytes, tag = 16 bytes). Otherwise values like
  // ISO timestamps ("1990-05-15T00:00:00.000Z") would be misinterpreted as
  // ciphertext and crash with "Invalid initialization vector".
  const isHexOfLength = (s: string, len?: number) =>
    /^[0-9a-f]*$/i.test(s) && (len === undefined || s.length === len);
  // Empty ciphertext is valid (empty plaintext); iv (12 bytes) and tag (16 bytes) must be exact.
  if (!isHexOfLength(ivHex, 24) || !isHexOfLength(ctHex) || !isHexOfLength(tagHex, 32)) {
    return encoded;
  }

  const key = getKeyForVersion(version);
  const decipher = createDecipheriv(ALGO, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return decipher.update(Buffer.from(ctHex, 'hex')).toString('utf8') + decipher.final('utf8');
}

/**
 * Resolves the blind-index pepper key.
 *
 * The pepper is deliberately separate from the encryption key so that a
 * compromise of one does not weaken the other, and so hashes cannot be
 * correlated with ciphertexts produced by another system.
 */
function getBlindIndexKey(): Buffer {
  const hex = getDynamicEnvVar('FIELD_ENCRYPTION_BLIND_INDEX_KEY') ?? '';
  if (hex.length !== 64)
    throw new Error(
      'FIELD_ENCRYPTION_BLIND_INDEX_KEY must be a 64-char hex string (32 bytes)'
    );
  return Buffer.from(hex, 'hex');
}

/**
 * Computes a deterministic HMAC-SHA256 "blind index" for a PHI value.
 *
 * AES-256-GCM ciphertext is randomized (random IV), so encrypted columns can
 * never be queried directly. The blind index is deterministic — the same
 * normalized plaintext always yields the same 64-char hex digest — which
 * allows equality lookups (`{ nationalIdHash: blindIndex(nationalId) }`)
 * without ever storing or querying the plaintext.
 *
 * Trade-off: determinism leaks equality (two records with the same value are
 * linkable). This is an accepted trade-off for searchability; the separate
 * pepper limits cross-system correlation.
 *
 * Values are normalized (trimmed + lowercased) before hashing so that
 * formatting differences do not break lookups.
 */
export function blindIndex(plaintext: string): string {
  const key = getBlindIndexKey();
  const normalized = plaintext.trim().toLowerCase();
  return createHmac('sha256', key).update(normalized, 'utf8').digest('hex');
}
