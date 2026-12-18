#!/usr/bin/env node
/**
 * Generate `.env.example` and `docs/ENV_REFERENCE.md` directly from the
 * canonical Zod environment schemas:
 *   - apps/api/src/config/env.schema.ts
 *   - apps/stellar-service/src/config.schema.ts
 *   - apps/web/src/lib/env.schema.ts
 *
 * Usage:
 *   node scripts/generate-env-docs.mjs          # regenerate files
 *   node scripts/generate-env-docs.mjs --check  # exit 1 if files are stale
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SCHEMA_SOURCES = [
  {
    scope: 'API',
    file: 'apps/api/src/config/env.schema.ts',
  },
  {
    scope: 'Stellar Service',
    file: 'apps/stellar-service/src/config.schema.ts',
  },
  {
    scope: 'Web Frontend',
    file: 'apps/web/src/lib/env.schema.ts',
  },
];

// Safe non-secret example values for required or secret variables in `.env.example`
const EXAMPLE_VALUES = {
  MONGO_URI: 'mongodb://localhost:27017/health_watchers',
  JWT_ACCESS_TOKEN_SECRET: 'dev-access-token-secret-change-in-production',
  JWT_REFRESH_TOKEN_SECRET: 'dev-refresh-token-secret-change-in-production',
  JWT_TEMP_TOKEN_SECRET: 'dev-temp-token-secret-change-in-production-min-32-chars',
  FIELD_ENCRYPTION_KEY: 'replace-with-64-char-hex-string',
  FIELD_ENCRYPTION_BLIND_INDEX_KEY: '',
  AUDIT_ENCRYPTION_KEY: '',
  BACKUP_ENCRYPTION_KEY: 'replace-with-strong-passphrase-min-32-chars',
  DOCUMENT_ENCRYPTION_KEY: '',
  STELLAR_SECRET_KEY: 'your-stellar-secret-key-testnet-only',
  STELLAR_PLATFORM_PUBLIC_KEY: 'your-stellar-platform-public-key',
  STELLAR_SERVICE_SECRET: 'your-super-secret-key-change-in-production',
  GEMINI_API_KEY: '',
  REDIS_URL: 'redis://localhost:6379',
  SMTP_HOST: 'localhost',
  SENTRY_DSN: '',
  NEXT_PUBLIC_SENTRY_DSN: '',
};

/**
 * Parse a Zod `z.object({ ... })` source file into ordered field descriptors.
 * Recognises `// === Section Name ===` comments and chained Zod calls
 * (`.enum(...)`, `.default(...)`, `.optional()`, `.min(...)`, `.length(...)`,
 * `.url()`, `.describe(...)`, `positiveIntString('...')`).
 */
function parseSchemaFile(relPath, scope) {
  const absPath = path.join(ROOT, relPath);
  const content = fs.readFileSync(absPath, 'utf8');
  const lines = content.split(/\r?\n/);

  const fields = [];
  let currentSection = scope;
  let inObject = false;
  let currentKey = null;
  let buffer = [];

  function flushField() {
    if (!currentKey) return;
    const expr = buffer.join('\n');

    const descMatch = expr.match(/\.describe\(\s*(['"`])([\s\S]*?)\1\s*\)/);
    const description = descMatch ? descMatch[2].replace(/\s+/g, ' ').trim() : '';

    const enumMatch = expr.match(/\.enum\(\s*\[([^\]]+)\]\s*\)/);
    const enumValues = enumMatch
      ? [...enumMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
      : null;

    const posIntMatch = expr.match(/positiveIntString\(\s*['"]([^'"]+)['"]\s*\)/);
    const defaultMatch = expr.match(/\.default\(\s*['"]([^'"]*)['"]\s*\)/);
    const defaultValue = posIntMatch
      ? posIntMatch[1]
      : defaultMatch
        ? defaultMatch[1]
        : undefined;

    const isOptional = /\.optional\(\)/.test(expr);
    const isRequired = !isOptional && defaultValue === undefined;
    const minMatch = expr.match(/\.min\(\s*(\d+)/);
    const lengthMatch = expr.match(/\.length\(\s*(\d+)/);
    const isUrl = /\.url\(/.test(expr);
    const isPositiveInt = Boolean(posIntMatch) || /\\d\+/.test(expr);

    const constraints = [];
    if (enumValues) constraints.push(`enum: ${enumValues.map((v) => `\`${v}\``).join(' | ')}`);
    if (lengthMatch) constraints.push(`exact length ${lengthMatch[1]}`);
    if (minMatch && Number(minMatch[1]) > 1) constraints.push(`min length ${minMatch[1]}`);
    if (isUrl) constraints.push('valid URL');
    if (isPositiveInt) constraints.push('positive integer');

    fields.push({
      key: currentKey,
      section: currentSection,
      scope,
      source: relPath,
      description,
      defaultValue,
      isRequired,
      isOptional,
      constraints,
    });

    currentKey = null;
    buffer = [];
  }

  for (const line of lines) {
    if (/z\.object\(\{/.test(line)) {
      inObject = true;
      continue;
    }
    if (inObject && /^\}\);/.test(line.trim())) {
      flushField();
      inObject = false;
      continue;
    }
    if (!inObject) continue;

    const sectionMatch = line.match(/^\s*\/\/\s*===\s*(.+?)\s*===\s*$/);
    if (sectionMatch) {
      flushField();
      currentSection = sectionMatch[1].trim();
      continue;
    }

    const fieldStart = line.match(/^\s{2}([A-Z][A-Z0-9_]+):\s*(.*)$/);
    if (fieldStart) {
      flushField();
      currentKey = fieldStart[1];
      buffer = [fieldStart[2]];
      continue;
    }

    if (currentKey) {
      buffer.push(line);
    }
  }
  flushField();

  return fields;
}

function collectAllFields() {
  const byKey = new Map();
  const ordered = [];

  for (const src of SCHEMA_SOURCES) {
    const parsed = parseSchemaFile(src.file, src.scope);
    for (const field of parsed) {
      const existing = byKey.get(field.key);
      if (existing) {
        // Merge scope and prefer the richer metadata without duplicating keys
        if (!existing.scopes.includes(field.scope)) {
          existing.scopes.push(field.scope);
        }
        if (!existing.sources.includes(field.source)) {
          existing.sources.push(field.source);
        }
        if (field.isRequired) existing.isRequired = true;
        if (!existing.description && field.description) {
          existing.description = field.description;
        }
        if (existing.defaultValue === undefined && field.defaultValue !== undefined) {
          existing.defaultValue = field.defaultValue;
        }
      } else {
        const entry = {
          ...field,
          scopes: [field.scope],
          sources: [field.source],
        };
        byKey.set(field.key, entry);
        ordered.push(entry);
      }
    }
  }

  return ordered;
}

function groupBySection(fields) {
  const sections = new Map();
  for (const field of fields) {
    if (!sections.has(field.section)) {
      sections.set(field.section, []);
    }
    sections.get(field.section).push(field);
  }
  return sections;
}

function slugify(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

function renderEnvExample(fields) {
  const sections = groupBySection(fields);
  const out = [
    '# ============================================================',
    '# Health Watchers Environment Configuration',
    '# ============================================================',
    '# AUTO-GENERATED from Zod environment schemas:',
    '#   - apps/api/src/config/env.schema.ts',
    '#   - apps/stellar-service/src/config.schema.ts',
    '#   - apps/web/src/lib/env.schema.ts',
    '#',
    '# Do not edit this file by hand. Update the Zod schema and run:',
    '#   npm run env:generate',
    '#',
    '# Create a local .env by copying this file and filling in values.',
    '# NEVER commit .env to git.',
    '',
  ];

  for (const [section, items] of sections.entries()) {
    out.push('# ============================================================');
    out.push(`# ${section}`);
    out.push('# ============================================================');
    for (const item of items) {
      if (item.description) {
        out.push(`# ${item.description}`);
      }
      const value =
        item.key in EXAMPLE_VALUES
          ? EXAMPLE_VALUES[item.key]
          : item.defaultValue !== undefined
            ? item.defaultValue
            : '';
      out.push(`${item.key}=${value}`);
    }
    out.push('');
  }

  return out.join('\n');
}

function renderEnvReference(fields) {
  const sections = groupBySection(fields);
  const out = [
    '# Environment Variables Reference',
    '',
    '> **Auto-generated** from the Zod validation schemas in:',
    '> - [`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts)',
    '> - [`apps/stellar-service/src/config.schema.ts`](../apps/stellar-service/src/config.schema.ts)',
    '> - [`apps/web/src/lib/env.schema.ts`](../apps/web/src/lib/env.schema.ts)',
    '>',
    '> Do not edit this file manually. Update the corresponding Zod schema and run `npm run env:generate`.',
    '',
    '## Table of Contents',
    '',
  ];

  let idx = 1;
  for (const section of sections.keys()) {
    out.push(`${idx}. [${section}](#${slugify(section)})`);
    idx += 1;
  }
  out.push('');

  for (const [section, items] of sections.entries()) {
    out.push(`## ${section}`);
    out.push('');
    out.push('| Variable | Scope | Required | Default | Constraints | Description |');
    out.push('|----------|-------|----------|---------|-------------|-------------|');
    for (const item of items) {
      const scopeStr = item.scopes.join(', ');
      const reqStr = item.isRequired ? 'Yes' : 'No';
      const defStr = item.defaultValue !== undefined ? `\`${item.defaultValue}\`` : '—';
      const consStr = item.constraints.length > 0 ? item.constraints.join('; ') : '—';
      const descStr = (item.description || '—').replace(/\|/g, '\\|');
      out.push(`| \`${item.key}\` | ${scopeStr} | ${reqStr} | ${defStr} | ${consStr} | ${descStr} |`);
    }
    out.push('');
  }

  return out.join('\n');
}

const checkMode = process.argv.includes('--check');
const fields = collectAllFields();

const envExamplePath = path.join(ROOT, '.env.example');
const envRefPath = path.join(ROOT, 'docs/ENV_REFERENCE.md');

const nextEnvExample = renderEnvExample(fields);
const nextEnvRef = renderEnvReference(fields);

if (checkMode) {
  const currentExample = fs.existsSync(envExamplePath)
    ? fs.readFileSync(envExamplePath, 'utf8')
    : '';
  const currentRef = fs.existsSync(envRefPath) ? fs.readFileSync(envRefPath, 'utf8') : '';

  const stale = [];
  if (currentExample !== nextEnvExample) stale.push('.env.example');
  if (currentRef !== nextEnvRef) stale.push('docs/ENV_REFERENCE.md');

  if (stale.length > 0) {
    console.error(
      `Environment docs are out of date (${stale.join(', ')}). Run "npm run env:generate" and commit the result.`
    );
    process.exit(1);
  }
  console.log(
    `OK: .env.example and docs/ENV_REFERENCE.md are up to date (${fields.length} unique variables).`
  );
  process.exit(0);
}

fs.writeFileSync(envExamplePath, nextEnvExample, 'utf8');
fs.writeFileSync(envRefPath, nextEnvRef, 'utf8');
console.log(
  `Generated .env.example and docs/ENV_REFERENCE.md (${fields.length} unique variables, 0 duplicates).`
);
