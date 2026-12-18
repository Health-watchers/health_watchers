#!/usr/bin/env node
/**
 * Validates that Kubernetes ExternalSecret manifests cover every secret key
 * declared in `SECRET_ENV_KEYS` in `apps/api/src/config/env.ts`, preventing
 * drift between the Zod env schema and Kubernetes manifests.
 *
 * Usage:
 *   node scripts/k8s/sync-external-secrets.mjs --check
 *   node scripts/k8s/sync-external-secrets.mjs --print
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');

const ENV_TS_PATH = resolve(repoRoot, 'apps/api/src/config/env.ts');
const MANIFEST_PATHS = [
  resolve(repoRoot, 'k8s/external-secrets.yaml'),
  resolve(repoRoot, 'k8s/external-secrets-enhanced.yaml'),
];

function extractSecretKeysFromEnvSchema(source) {
  const match = source.match(/export\s+const\s+SECRET_ENV_KEYS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/);
  if (!match) {
    throw new Error(`Could not find SECRET_ENV_KEYS in ${ENV_TS_PATH}`);
  }
  const keys = [];
  for (const m of match[1].matchAll(/['"]([A-Z0-9_]+)['"]/g)) {
    keys.push(m[1]);
  }
  return keys;
}

function extractSecretKeysFromManifest(yamlSource) {
  const keys = new Set();
  for (const m of yamlSource.matchAll(/^\s*-\s+secretKey:\s*([A-Z0-9_]+)\s*$/gm)) {
    keys.add(m[1]);
  }
  return keys;
}

const envSource = readFileSync(ENV_TS_PATH, 'utf8');
const requiredSecretKeys = extractSecretKeysFromEnvSchema(envSource);

const mode = process.argv[2] ?? '--check';

if (mode === '--print') {
  for (const key of requiredSecretKeys) {
    console.log(`    - secretKey: ${key}`);
    console.log(`      remoteRef:`);
    console.log(`        key: health-watchers/production`);
    console.log(`        property: ${key}`);
  }
  process.exit(0);
}

let hasDrift = false;
for (const manifestPath of MANIFEST_PATHS) {
  const yamlSource = readFileSync(manifestPath, 'utf8');
  const presentKeys = extractSecretKeysFromManifest(yamlSource);
  const missing = requiredSecretKeys.filter((k) => !presentKeys.has(k));

  if (missing.length > 0) {
    hasDrift = true;
    console.error(`Missing secret keys in ${manifestPath}: ${missing.join(', ')}`);
  } else {
    console.log(`OK: ${manifestPath} covers all ${requiredSecretKeys.length} env schema secret keys.`);
  }
}

if (hasDrift) {
  process.exit(1);
}
