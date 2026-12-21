'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { diffOpenApi, renderMarkdown } = require('../diff');
const { main, parseArgs } = require('../review');

const clone = (v) => JSON.parse(JSON.stringify(v));

const base = {
  openapi: '3.0.0',
  components: {
    schemas: {
      Patient: {
        type: 'object',
        required: ['id', 'name'],
        properties: { id: { type: 'string' }, name: { type: 'string' }, age: { type: 'integer' } },
      },
      Loop: { type: 'object', properties: { self: { $ref: '#/components/schemas/Loop' } } },
    },
  },
  paths: {
    '/patients': {
      get: {
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
        responses: {
          200: {
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Patient' } },
              },
            },
          },
          404: { description: 'nope' },
        },
      },
      post: {
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: { name: { type: 'string' }, status: { enum: ['a', 'b'] } },
              },
            },
          },
        },
        responses: { 201: { description: 'ok' } },
      },
    },
    '/loop': {
      get: {
        responses: {
          200: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Loop' } } },
          },
        },
      },
    },
    '/old': { get: { responses: { 200: { description: 'ok' } } } },
  },
};

const rules = (result) => result.all.map((c) => c.rule).sort();

test('identical specs produce no changes', () => {
  assert.equal(diffOpenApi(base, clone(base)).all.length, 0);
});

test('terminates on recursive schemas', () => {
  assert.equal(diffOpenApi(base, clone(base)).breaking.length, 0);
});

test('detects removed paths, operations and responses', () => {
  const head = clone(base);
  delete head.paths['/old'];
  delete head.paths['/patients'].post;
  delete head.paths['/patients'].get.responses[404];
  assert.deepEqual(rules(diffOpenApi(base, head)), [
    'operation-removed',
    'path-removed',
    'response-removed',
  ]);
});

test('detects response property removal, type change and optionality loss', () => {
  const head = clone(base);
  const patient = head.components.schemas.Patient;
  delete patient.properties.age;
  patient.properties.name.type = 'integer';
  patient.required = ['id'];
  const result = diffOpenApi(base, head);
  assert.deepEqual(rules(result), [
    'response-property-became-optional',
    'response-property-removed',
    'response-type-changed',
  ]);
  assert.ok(result.breaking.every((c) => c.path === '/patients' && c.method === 'GET'));
});

test('detects new required request fields, parameters and enum narrowing', () => {
  const head = clone(base);
  const body = head.paths['/patients'].post.requestBody.content['application/json'].schema;
  body.properties.dob = { type: 'string' };
  body.required.push('dob');
  body.properties.status.enum = ['a'];
  head.paths['/patients'].get.parameters.push({
    name: 'clinic',
    in: 'query',
    required: true,
    schema: { type: 'string' },
  });
  const result = diffOpenApi(base, head);
  assert.deepEqual(rules(result), [
    'request-enum-value-removed',
    'request-required-property-added',
    'required-parameter-added',
  ]);
});

test('optional additions are non-breaking', () => {
  const head = clone(base);
  head.components.schemas.Patient.properties.nickname = { type: 'string' };
  head.paths['/patients'].get.parameters.push({
    name: 'q',
    in: 'query',
    schema: { type: 'string' },
  });
  head.paths['/new'] = { get: { responses: { 200: { description: 'ok' } } } };
  const result = diffOpenApi(base, head);
  assert.equal(result.breaking.length, 0);
  assert.deepEqual(rules(result), [
    'optional-parameter-added',
    'path-added',
    'response-property-added',
  ]);
});

test('flags parameters that became required and newly required auth', () => {
  const head = clone(base);
  head.paths['/patients'].get.parameters[0].required = true;
  head.paths['/old'].get.security = [{ bearerAuth: [] }];
  const result = diffOpenApi(base, head);
  assert.deepEqual(rules(result), ['parameter-became-required', 'security-changed']);
  assert.equal(result.breaking.length, 2);
});

test('deprecation is a warning, not breaking', () => {
  const head = clone(base);
  head.paths['/old'].get.deprecated = true;
  const result = diffOpenApi(base, head);
  assert.equal(result.breaking.length, 0);
  assert.equal(result.warnings.length, 1);
});

test('markdown summary lists breaking changes and never includes payload data', () => {
  const head = clone(base);
  delete head.paths['/old'];
  const md = renderMarkdown(diffOpenApi(base, head));
  assert.match(md, /1 breaking change/);
  assert.match(md, /`\/old`/);
  assert.match(md, /changeset/);
  assert.match(renderMarkdown(diffOpenApi(base, clone(base))), /No breaking changes/);
});

test('CLI: exit codes, JSON output and malformed input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-contract-'));
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const head = clone(base);
  delete head.paths['/old'];
  const baseFile = write('base.json', base);
  const headFile = write('head.json', head);
  const outFile = path.join(dir, 'out.json');

  assert.equal(
    main(['--base', baseFile, '--head', headFile, '--format', 'json', '--output', outFile]),
    0
  );
  assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).breaking.length, 1);
  assert.equal(
    main(['--base', baseFile, '--head', headFile, '--output', outFile, '--fail-on-breaking']),
    1
  );
  assert.equal(
    main(['--base', baseFile, '--head', baseFile, '--output', outFile, '--fail-on-breaking']),
    0
  );

  const quiet = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(main(['--base', write('bad.json', '{nope'), '--head', headFile]), 2);
    assert.equal(main(['--base', write('nopaths.json', {}), '--head', headFile]), 2);
    assert.equal(main(['--base', path.join(dir, 'missing.json'), '--head', headFile]), 2);
    assert.equal(main(['--head', headFile]), 2);
    assert.equal(main(['--base']), 2);
  } finally {
    process.stderr.write = quiet;
  }
  assert.throws(() => parseArgs(['--bogus']), /Unknown argument/);
  assert.throws(() => parseArgs(['--base', 'a', '--head', 'b', '--format', 'xml']), /--format/);
});
