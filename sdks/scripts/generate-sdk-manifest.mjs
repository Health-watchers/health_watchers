#!/usr/bin/env node
/**
 * OpenAPI-driven SDK resource manifest generator (#1838).
 *
 * Reads `apps/api/docs/openapi.json` and generates a typed endpoint registry
 * for the TypeScript SDK so resource coverage automatically tracks the API
 * specification.
 *
 * Usage:
 *   node sdks/scripts/generate-sdk-manifest.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sdksDir = path.resolve(__dirname, '..');

const configPath = path.join(sdksDir, 'openapi-codegen.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const specPath = path.resolve(sdksDir, config.inputSpec);

if (!fs.existsSync(specPath)) {
  console.error(`OpenAPI spec not found at ${specPath}`);
  process.exit(1);
}

const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const paths = spec.paths ?? {};
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

const grouped = {};
for (const resource of config.resources) {
  grouped[resource.name] = [];
}

for (const [routePath, pathItem] of Object.entries(paths)) {
  const matched = config.resources.find(
    (r) => routePath === r.pathPrefix || routePath.startsWith(`${r.pathPrefix}/`)
  );
  if (!matched || !pathItem || typeof pathItem !== 'object') continue;

  for (const [method, operation] of Object.entries(pathItem)) {
    if (!HTTP_METHODS.has(method.toLowerCase())) continue;
    grouped[matched.name].push({
      method: method.toUpperCase(),
      path: routePath,
      summary: typeof operation?.summary === 'string' ? operation.summary : '',
    });
  }
}

const tsOutputPath = path.resolve(sdksDir, config.targets.typescript.outputManifest);
fs.mkdirSync(path.dirname(tsOutputPath), { recursive: true });

const tsLines = [
  '// AUTO-GENERATED from apps/api/docs/openapi.json by sdks/scripts/generate-sdk-manifest.mjs',
  '// Do not edit by hand — re-run `node sdks/scripts/generate-sdk-manifest.mjs` after OpenAPI updates.',
  '',
  'export interface OpenApiOperationDescriptor {',
  "  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';",
  '  readonly path: string;',
  '  readonly summary: string;',
  '}',
  '',
  `export const OPENAPI_SDK_RESOURCES = ${JSON.stringify(grouped, null, 2)} as const;`,
  '',
  'export type OpenApiSdkResourceName = keyof typeof OPENAPI_SDK_RESOURCES;',
  '',
];

fs.writeFileSync(tsOutputPath, tsLines.join('\n'), 'utf8');
console.log(`Generated ${path.relative(sdksDir, tsOutputPath)}`);
for (const [name, ops] of Object.entries(grouped)) {
  console.log(`  - ${name}: ${ops.length} operations`);
}
