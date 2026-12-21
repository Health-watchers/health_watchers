'use strict';

/**
 * OpenAPI contract differ.
 *
 * Compares two OpenAPI 3.x documents (base vs head) and classifies every
 * difference that affects API consumers as `breaking`, `warning` or `info`.
 * It is intentionally dependency-free so it can run in CI before `npm ci`
 * and against any pair of spec snapshots.
 *
 * Direction matters when judging a schema change:
 *   - request  (client -> server): adding a required field or narrowing a type breaks clients.
 *   - response (server -> client): removing a field or changing its type breaks clients.
 */

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

const SEVERITY = { BREAKING: 'breaking', WARNING: 'warning', INFO: 'info' };

function resolveRef(doc, node) {
  let current = node;
  const seen = new Set();
  while (current && typeof current === 'object' && typeof current.$ref === 'string') {
    if (seen.has(current.$ref)) return {};
    seen.add(current.$ref);
    const ref = current.$ref;
    if (!ref.startsWith('#/')) return {};
    current = ref
      .slice(2)
      .split('/')
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce((acc, key) => (acc == null ? undefined : acc[key]), doc);
  }
  return current && typeof current === 'object' ? current : {};
}

function typeOf(schema) {
  if (!schema) return undefined;
  if (Array.isArray(schema.type)) return [...schema.type].sort().join('|');
  if (schema.type) return schema.type;
  if (schema.properties) return 'object';
  if (schema.items) return 'array';
  return undefined;
}

function jsonSchemaOf(doc, content) {
  if (!content || typeof content !== 'object') return undefined;
  const entry = content['application/json'] || content[Object.keys(content)[0]];
  return entry && entry.schema ? resolveRef(doc, entry.schema) : undefined;
}

class Collector {
  constructor() {
    this.changes = [];
  }

  add(severity, rule, method, path, location, message) {
    this.changes.push({
      severity,
      rule,
      method: method ? method.toUpperCase() : undefined,
      path,
      location,
      message,
    });
  }
}

function compareSchemas(ctx, baseSchema, headSchema, direction, where, pointer, seen) {
  const base = resolveRef(ctx.baseDoc, baseSchema);
  const head = resolveRef(ctx.headDoc, headSchema);
  // Keyed on the ref pair (not the pointer) so recursive schemas terminate.
  const key = `${baseSchema && baseSchema.$ref}|${headSchema && headSchema.$ref}|${direction}`;
  if ((baseSchema && baseSchema.$ref) || (headSchema && headSchema.$ref)) {
    if (seen.has(key)) return;
    seen.add(key);
  }
  const { out, method, path } = where;
  const location = where.location + (pointer ? ` ${pointer}` : '');

  const baseType = typeOf(base);
  const headType = typeOf(head);
  if (baseType && headType && baseType !== headType) {
    out.add(
      SEVERITY.BREAKING,
      `${direction}-type-changed`,
      method,
      path,
      location,
      `${direction} type changed from \`${baseType}\` to \`${headType}\``
    );
    return;
  }

  if (base.format !== head.format && (base.format || head.format)) {
    out.add(
      SEVERITY.WARNING,
      `${direction}-format-changed`,
      method,
      path,
      location,
      `${direction} format changed from \`${base.format || 'none'}\` to \`${head.format || 'none'}\``
    );
  }

  if (Array.isArray(base.enum) || Array.isArray(head.enum)) {
    const baseEnum = new Set(base.enum || []);
    const headEnum = new Set(head.enum || []);
    const removed = [...baseEnum].filter((v) => !headEnum.has(v));
    const added = [...headEnum].filter((v) => !baseEnum.has(v));
    if (base.enum && !head.enum && direction === 'response') {
      // Constraint removed on a response: consumers may now see unknown values.
      out.add(
        SEVERITY.WARNING,
        'response-enum-removed',
        method,
        path,
        location,
        'enum constraint was removed; consumers may receive unexpected values'
      );
    } else if (removed.length && direction === 'request') {
      out.add(
        SEVERITY.BREAKING,
        'request-enum-value-removed',
        method,
        path,
        location,
        `request enum no longer accepts ${removed.map((v) => `\`${v}\``).join(', ')}`
      );
    } else if (added.length && direction === 'response' && base.enum) {
      out.add(
        SEVERITY.BREAKING,
        'response-enum-value-added',
        method,
        path,
        location,
        `response enum may now return ${added.map((v) => `\`${v}\``).join(', ')}`
      );
    }
  }

  if (headType === 'array' || baseType === 'array') {
    if (base.items && head.items) {
      compareSchemas(ctx, base.items, head.items, direction, where, `${pointer}[]`, seen);
    }
    return;
  }

  const baseProps = base.properties || {};
  const headProps = head.properties || {};
  const baseRequired = new Set(base.required || []);
  const headRequired = new Set(head.required || []);

  for (const name of Object.keys(baseProps)) {
    const propPointer = `${pointer}.${name}`;
    if (!(name in headProps)) {
      if (direction === 'response') {
        out.add(
          SEVERITY.BREAKING,
          'response-property-removed',
          method,
          path,
          location,
          `response property \`${name}\` was removed`
        );
      } else {
        out.add(
          SEVERITY.WARNING,
          'request-property-removed',
          method,
          path,
          location,
          `request property \`${name}\` is no longer accepted`
        );
      }
      continue;
    }
    compareSchemas(ctx, baseProps[name], headProps[name], direction, where, propPointer, seen);
  }

  for (const name of Object.keys(headProps)) {
    if (name in baseProps) continue;
    if (direction === 'request' && headRequired.has(name)) {
      out.add(
        SEVERITY.BREAKING,
        'request-required-property-added',
        method,
        path,
        location,
        `new required request property \`${name}\``
      );
    } else {
      out.add(
        SEVERITY.INFO,
        `${direction}-property-added`,
        method,
        path,
        location,
        `${direction} property \`${name}\` was added`
      );
    }
  }

  for (const name of headRequired) {
    if (!baseRequired.has(name) && name in baseProps && direction === 'request') {
      out.add(
        SEVERITY.BREAKING,
        'request-property-became-required',
        method,
        path,
        location,
        `request property \`${name}\` became required`
      );
    }
  }
  for (const name of baseRequired) {
    if (!headRequired.has(name) && name in headProps && direction === 'response') {
      out.add(
        SEVERITY.BREAKING,
        'response-property-became-optional',
        method,
        path,
        location,
        `response property \`${name}\` is no longer guaranteed`
      );
    }
  }
}

function collectParameters(doc, pathItem, operation) {
  const merged = new Map();
  for (const raw of [...(pathItem.parameters || []), ...(operation.parameters || [])]) {
    const param = resolveRef(doc, raw);
    if (param.name && param.in) merged.set(`${param.in}:${param.name}`, param);
  }
  return merged;
}

function compareOperation(ctx, path, method, baseOp, headOp, basePathItem, headPathItem) {
  const out = ctx.out;
  const where = (location) => ({ out, method, path, location });

  if (!baseOp.deprecated && headOp.deprecated) {
    out.add(
      SEVERITY.WARNING,
      'operation-deprecated',
      method,
      path,
      'operation',
      'operation was deprecated'
    );
  }

  const baseParams = collectParameters(ctx.baseDoc, basePathItem, baseOp);
  const headParams = collectParameters(ctx.headDoc, headPathItem, headOp);
  for (const [key, param] of baseParams) {
    const [where_, name] = key.split(':');
    if (!headParams.has(key)) {
      out.add(
        SEVERITY.WARNING,
        'parameter-removed',
        method,
        path,
        `${where_} parameter`,
        `parameter \`${name}\` was removed`
      );
      continue;
    }
    const next = headParams.get(key);
    if (!param.required && next.required) {
      out.add(
        SEVERITY.BREAKING,
        'parameter-became-required',
        method,
        path,
        `${where_} parameter`,
        `parameter \`${name}\` became required`
      );
    }
    if (param.schema && next.schema) {
      compareSchemas(
        ctx,
        param.schema,
        next.schema,
        'request',
        where(`${where_} parameter \`${name}\``),
        '',
        new Set()
      );
    }
  }
  for (const [key, param] of headParams) {
    if (baseParams.has(key)) continue;
    const [where_, name] = key.split(':');
    out.add(
      param.required ? SEVERITY.BREAKING : SEVERITY.INFO,
      param.required ? 'required-parameter-added' : 'optional-parameter-added',
      method,
      path,
      `${where_} parameter`,
      `${param.required ? 'required' : 'optional'} parameter \`${name}\` was added`
    );
  }

  const baseBody = resolveRef(ctx.baseDoc, baseOp.requestBody);
  const headBody = resolveRef(ctx.headDoc, headOp.requestBody);
  if (!baseOp.requestBody && headOp.requestBody) {
    out.add(
      headBody.required ? SEVERITY.BREAKING : SEVERITY.INFO,
      headBody.required ? 'required-request-body-added' : 'optional-request-body-added',
      method,
      path,
      'request body',
      `${headBody.required ? 'required' : 'optional'} request body was added`
    );
  } else if (baseOp.requestBody && !headOp.requestBody) {
    out.add(
      SEVERITY.WARNING,
      'request-body-removed',
      method,
      path,
      'request body',
      'request body was removed'
    );
  } else if (baseOp.requestBody && headOp.requestBody) {
    if (!baseBody.required && headBody.required) {
      out.add(
        SEVERITY.BREAKING,
        'request-body-became-required',
        method,
        path,
        'request body',
        'request body became required'
      );
    }
    const baseSchema = jsonSchemaOf(ctx.baseDoc, baseBody.content);
    const headSchema = jsonSchemaOf(ctx.headDoc, headBody.content);
    if (baseSchema && headSchema) {
      compareSchemas(ctx, baseSchema, headSchema, 'request', where('request body'), '', new Set());
    }
  }

  const baseResponses = baseOp.responses || {};
  const headResponses = headOp.responses || {};
  for (const status of Object.keys(baseResponses)) {
    if (!(status in headResponses)) {
      out.add(
        SEVERITY.BREAKING,
        'response-removed',
        method,
        path,
        `response ${status}`,
        `response \`${status}\` was removed`
      );
      continue;
    }
    const baseSchema = jsonSchemaOf(
      ctx.baseDoc,
      resolveRef(ctx.baseDoc, baseResponses[status]).content
    );
    const headSchema = jsonSchemaOf(
      ctx.headDoc,
      resolveRef(ctx.headDoc, headResponses[status]).content
    );
    if (baseSchema && headSchema) {
      compareSchemas(
        ctx,
        baseSchema,
        headSchema,
        'response',
        where(`response ${status}`),
        '',
        new Set()
      );
    } else if (baseSchema && !headSchema) {
      out.add(
        SEVERITY.BREAKING,
        'response-body-removed',
        method,
        path,
        `response ${status}`,
        `response \`${status}\` no longer declares a body`
      );
    }
  }
  for (const status of Object.keys(headResponses)) {
    if (!(status in baseResponses)) {
      out.add(
        SEVERITY.INFO,
        'response-added',
        method,
        path,
        `response ${status}`,
        `response \`${status}\` was added`
      );
    }
  }

  const baseSecurity = JSON.stringify(baseOp.security ?? ctx.baseDoc.security ?? []);
  const headSecurity = JSON.stringify(headOp.security ?? ctx.headDoc.security ?? []);
  if (baseSecurity !== headSecurity) {
    const hadAuth = baseSecurity !== '[]' && baseSecurity !== '[{}]';
    const hasAuth = headSecurity !== '[]' && headSecurity !== '[{}]';
    out.add(
      hasAuth && !hadAuth ? SEVERITY.BREAKING : SEVERITY.WARNING,
      'security-changed',
      method,
      path,
      'security',
      hasAuth && !hadAuth ? 'authentication is now required' : 'security requirements changed'
    );
  }
}

/**
 * @param {object} baseDoc OpenAPI document from the base branch
 * @param {object} headDoc OpenAPI document from the PR branch
 * @returns {{breaking: object[], warnings: object[], info: object[], all: object[]}}
 */
function diffOpenApi(baseDoc, headDoc) {
  const out = new Collector();
  const ctx = { baseDoc, headDoc, out };
  const basePaths = baseDoc.paths || {};
  const headPaths = headDoc.paths || {};

  for (const path of Object.keys(basePaths).sort()) {
    if (!(path in headPaths)) {
      out.add(SEVERITY.BREAKING, 'path-removed', undefined, path, 'path', 'path was removed');
      continue;
    }
    for (const method of HTTP_METHODS) {
      const baseOp = basePaths[path][method];
      const headOp = headPaths[path][method];
      if (baseOp && !headOp) {
        out.add(
          SEVERITY.BREAKING,
          'operation-removed',
          method,
          path,
          'operation',
          'operation was removed'
        );
      } else if (baseOp && headOp) {
        compareOperation(ctx, path, method, baseOp, headOp, basePaths[path], headPaths[path]);
      }
    }
  }
  for (const path of Object.keys(headPaths).sort()) {
    if (!(path in basePaths)) {
      out.add(SEVERITY.INFO, 'path-added', undefined, path, 'path', 'path was added');
      continue;
    }
    for (const method of HTTP_METHODS) {
      if (headPaths[path][method] && !basePaths[path][method]) {
        out.add(SEVERITY.INFO, 'operation-added', method, path, 'operation', 'operation was added');
      }
    }
  }

  const all = out.changes;
  return {
    breaking: all.filter((c) => c.severity === SEVERITY.BREAKING),
    warnings: all.filter((c) => c.severity === SEVERITY.WARNING),
    info: all.filter((c) => c.severity === SEVERITY.INFO),
    all,
  };
}

function formatChange(change) {
  const endpoint = change.method ? `${change.method} ${change.path}` : change.path;
  return `- \`${endpoint}\` (${change.location}): ${change.message}`;
}

/** Render a PR-ready Markdown summary. Contains only API shape metadata, never payload data. */
function renderMarkdown(result, options = {}) {
  const title = options.title || 'API contract review';
  const lines = [`## ${title}`, ''];
  const status = result.breaking.length
    ? `🔴 **${result.breaking.length} breaking change(s)**`
    : '✅ **No breaking changes**';
  lines.push(
    status,
    '',
    '| Breaking | Warnings | Non-breaking |',
    '| --- | --- | --- |',
    `| ${result.breaking.length} | ${result.warnings.length} | ${result.info.length} |`,
    ''
  );
  const section = (heading, items) => {
    if (!items.length) return;
    lines.push(`### ${heading} (${items.length})`, '', ...items.map(formatChange), '');
  };
  section('Breaking changes', result.breaking);
  section('Warnings', result.warnings);
  section('Non-breaking changes', result.info);
  if (result.breaking.length) {
    lines.push(
      'Breaking changes require a changeset and a migration note in `docs/API_MIGRATION_GUIDE.md`.',
      ''
    );
  }
  return lines.join('\n');
}

module.exports = { diffOpenApi, renderMarkdown, resolveRef, SEVERITY };
