'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  checkMigrations,
  checkFeatureFlags,
  checkDeploymentRollback,
  checkHelmRollback,
  extractDownBody,
  verify,
  parseArgs,
  main,
} = require('../rollback-dry-run');

const codes = (f) => f.map((x) => `${x.code}:${x.subject}`).sort();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
const migDir = (files) => {
  const dir = tmp();
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
  return dir;
};
const GOOD = `export async function up(db) { await db.a(); }\nexport async function down(db) { await db.b(); }\n`;

// ── migrations ──────────────────────────────────────────────────────────────
test('reversible migrations pass', () => {
  const dir = migDir({ '20260101_a.ts': GOOD, '20260102120000_b.ts': GOOD });
  assert.deepEqual(checkMigrations(dir), []);
});

test('missing, throwing, empty and misnamed down are reported', () => {
  const dir = migDir({
    '20260101_nodown.ts': 'export async function up(db) {}\n',
    '20260102_throws.ts':
      'export async function up(db) {}\nexport async function down() { throw new Error("no"); }\n',
    '20260103_empty.ts':
      'export async function up(db) {}\nexport async function down(db) { /* nothing */ }\n',
    'bad-name.ts': GOOD,
  });
  assert.deepEqual(codes(checkMigrations(dir)), [
    'BAD_MIGRATION_NAME:bad-name.ts',
    'EMPTY_DOWN:20260103_empty.ts',
    'IRREVERSIBLE_DOWN:20260102_throws.ts',
    'NO_DOWN:20260101_nodown.ts',
  ]);
});

test('down bodies are extracted for all export styles, ignoring braces in strings and comments', () => {
  assert.equal(
    extractDownBody('export const down = async (db) => { await db.x("}"); };').trim(),
    'await db.x("}");'
  );
  assert.equal(
    extractDownBody(
      "export async function down(db) { await db.x('{'); }\nexport const z = 1;"
    ).trim(),
    "await db.x('{');"
  );
  assert.equal(extractDownBody('// export function down() {}\nexport const up = () => {};'), null);
  assert.equal(extractDownBody('export const up = () => {};'), null);
  assert.equal(extractDownBody('export async function down() { /* } */ }').trim(), '');
  assert.equal(
    extractDownBody('exports.down = async function (db) { await db.y(); };').trim(),
    'await db.y();'
  );
});

test('--since only requires reversibility for newer migrations', () => {
  const dir = migDir({
    '20260101_old.ts': 'export async function up() {}\n',
    '20260201_new.ts': GOOD,
  });
  assert.deepEqual(checkMigrations(dir, { since: '20260101_old.ts' }), []);
  assert.equal(checkMigrations(dir).length, 1);
  assert.equal(checkMigrations(dir, { since: 'nope.ts' })[0].code, 'UNKNOWN_SINCE');
});

test('missing or empty directory is an error', () => {
  assert.equal(checkMigrations('/definitely/not/here')[0].code, 'MIGRATIONS_UNREADABLE');
  assert.equal(checkMigrations(tmp())[0].code, 'NO_MIGRATIONS');
});

test('repository migrations are all reversible', () => {
  const dir = path.resolve(__dirname, '../../../apps/api/src/migrations');
  assert.deepEqual(
    checkMigrations(dir).filter((f) => f.severity === 'error'),
    []
  );
});

// ── feature flags ───────────────────────────────────────────────────────────
const flag = (o) => ({
  key: 'new-ui',
  default: false,
  enabled: false,
  rolloutPercentage: 0,
  clinicOverrides: [],
  ...o,
});

test('well-formed new flag passes', () => {
  assert.deepEqual(checkFeatureFlags({ flags: [flag()] }, ['new-ui']), []);
  assert.deepEqual(checkFeatureFlags([flag()], ['NEW-UI']), []);
});

test('missing, fail-open and already-full flags block activation', () => {
  assert.deepEqual(codes(checkFeatureFlags([], ['ghost'])), ['FLAG_MISSING:ghost']);
  assert.deepEqual(codes(checkFeatureFlags([flag({ default: true })], ['new-ui'])), [
    'FLAG_FAILS_OPEN:new-ui',
  ]);
  assert.deepEqual(
    codes(checkFeatureFlags([flag({ enabled: true, rolloutPercentage: 100 })], ['new-ui'])),
    ['FLAG_ALREADY_FULL:new-ui']
  );
});

test('malformed snapshots and rollout values are reported', () => {
  assert.equal(checkFeatureFlags({ nope: 1 }, [])[0].code, 'FLAGS_INVALID');
  assert.deepEqual(codes(checkFeatureFlags([{ enabled: true }], [])), [
    'FLAG_MALFORMED:flags-file',
  ]);
  assert.deepEqual(codes(checkFeatureFlags([flag({ rolloutPercentage: 150 })], [])), [
    'FLAG_BAD_ROLLOUT:new-ui',
  ]);
  assert.deepEqual(codes(checkFeatureFlags([flag({ rolloutPercentage: 20 })], [])), [
    'FLAG_AMBIGUOUS:new-ui',
  ]);
});

test('clinic identifiers are counted but never printed', () => {
  const secretId = '64b7f0c2a1b2c3d4e5f60718';
  const f = flag({
    clinicOverrides: [{ clinicId: secretId, enabled: true, rolloutPercentage: 100 }],
  });
  const out = checkFeatureFlags([f], ['new-ui']);
  assert.deepEqual(codes(out), ['FLAG_CLINIC_OVERRIDES:new-ui']);
  assert.ok(!JSON.stringify(out).includes(secretId));
});

// ── cluster rollback targets ────────────────────────────────────────────────
const deploy = (o = {}) =>
  JSON.stringify({
    metadata: { annotations: { 'deployment.kubernetes.io/revision': '5' } },
    spec: {
      revisionHistoryLimit: o.limit,
      template: { spec: { containers: [{ image: o.image || 'r/api:v5' }] } },
    },
  });
const HISTORY =
  'deployment.apps/api\nREVISION  CHANGE-CAUSE\n3         <none>\n4         <none>\n5         <none>\n';
const revJson = (image) => JSON.stringify({ spec: { containers: [{ image }] } });

function fakeRun(over = {}) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    const key = `${cmd} ${args.join(' ')}`;
    for (const [pattern, res] of Object.entries(over)) {
      if (key.includes(pattern)) return { status: 0, stdout: '', stderr: '', ...res };
    }
    if (key.includes('get deployment')) return { status: 0, stdout: deploy(), stderr: '' };
    if (key.includes('--revision=')) return { status: 0, stdout: revJson('r/api:v4'), stderr: '' };
    if (key.includes('rollout history')) return { status: 0, stdout: HISTORY, stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  run.calls = calls;
  return run;
}
const check = (run) => checkDeploymentRollback({ name: 'api', namespace: 'health-watchers', run });

test('healthy rollback target passes and only read-only/dry-run commands are issued', () => {
  const run = fakeRun();
  assert.deepEqual(check(run), []);
  const verbs = run.calls.map((c) => c.join(' '));
  assert.ok(verbs.some((v) => v.includes('rollout undo deployment/api --dry-run=server')));
  assert.ok(verbs.every((v) => !/ (delete|apply|patch|scale|set image|edit) /.test(v)));
  for (const c of run.calls.filter((c) => c.includes('undo')))
    assert.ok(c.includes('--dry-run=server'));
});

test('context is forwarded to kubectl', () => {
  const run = fakeRun();
  checkDeploymentRollback({ name: 'api', namespace: 'ns', context: 'prod', run });
  assert.ok(run.calls.every((c) => c[1] === '--context' && c[2] === 'prod'));
});

test('unreadable deployment, bad JSON', () => {
  assert.equal(
    check(fakeRun({ 'get deployment': { status: 1, stderr: 'forbidden' } }))[0].code,
    'TARGET_UNREADABLE'
  );
  assert.equal(
    check(fakeRun({ 'get deployment': { stdout: 'not json' } }))[0].code,
    'TARGET_UNREADABLE'
  );
});

test('revisionHistoryLimit 0 and no previous revision', () => {
  assert.ok(
    codes(check(fakeRun({ 'get deployment': { stdout: deploy({ limit: 0 }) } }))).includes(
      'NO_HISTORY_RETAINED:health-watchers/deployment/api'
    )
  );
  const only = 'REVISION  CHANGE-CAUSE\n5         <none>\n';
  assert.ok(
    check(fakeRun({ 'rollout history deployment/api -n': { stdout: only } })).some(
      (f) => f.code === 'NO_ROLLBACK_TARGET'
    )
  );
});

test('unpinned and no-op targets', () => {
  const latest = check(fakeRun({ '--revision=': { stdout: revJson('r/api:latest') } }));
  assert.deepEqual(
    latest.map((f) => f.code),
    ['UNPINNED_TARGET_IMAGE']
  );
  const untagged = check(fakeRun({ '--revision=': { stdout: revJson('r/api') } }));
  assert.deepEqual(
    untagged.map((f) => f.code),
    ['UNPINNED_TARGET_IMAGE']
  );
  const digest = check(fakeRun({ '--revision=': { stdout: revJson('r/api@sha256:abc') } }));
  assert.deepEqual(digest, []);
  const same = check(fakeRun({ '--revision=': { stdout: revJson('r/api:v5') } }));
  assert.deepEqual(
    same.map((f) => f.code),
    ['NOOP_TARGET']
  );
});

test('uninspectable target revision is a warning', () => {
  const f = check(fakeRun({ '--revision=': { status: 1 } }));
  assert.deepEqual(
    f.map((x) => `${x.severity}:${x.code}`),
    ['warning:TARGET_UNINSPECTABLE']
  );
});

test('server-side undo dry-run rejection is an error with truncated stderr', () => {
  const f = check(fakeRun({ 'rollout undo': { status: 1, stderr: 'x'.repeat(1000) } }));
  assert.equal(f[0].code, 'UNDO_DRY_RUN_FAILED');
  assert.ok(f[0].message.length < 300);
});

// ── helm ────────────────────────────────────────────────────────────────────
const helmHist = JSON.stringify([
  { revision: 1, status: 'superseded' },
  { revision: 2, status: 'failed' },
  { revision: 3, status: 'superseded' },
  { revision: 4, status: 'deployed' },
]);
test('helm rollback targets the latest good previous revision', () => {
  const run = fakeRun({ 'helm history': { stdout: helmHist } });
  assert.deepEqual(checkHelmRollback({ release: 'hw', namespace: 'ns', run }), []);
  assert.ok(
    run.calls.some((c) => c.join(' ').startsWith('helm rollback hw 3 ') && c.includes('--dry-run'))
  );
});

test('helm failures', () => {
  const only = JSON.stringify([{ revision: 1, status: 'deployed' }]);
  assert.equal(
    checkHelmRollback({
      release: 'hw',
      namespace: 'n',
      run: fakeRun({ 'helm history': { stdout: only } }),
    })[0].code,
    'NO_ROLLBACK_TARGET'
  );
  assert.equal(
    checkHelmRollback({
      release: 'hw',
      namespace: 'n',
      run: fakeRun({ 'helm history': { status: 1 } }),
    })[0].code,
    'HELM_HISTORY_FAILED'
  );
  assert.equal(
    checkHelmRollback({
      release: 'hw',
      namespace: 'n',
      run: fakeRun({
        'helm history': { stdout: helmHist },
        'helm rollback': { status: 1, stderr: 'boom' },
      }),
    })[0].code,
    'UNDO_DRY_RUN_FAILED'
  );
});

// ── orchestration & CLI ─────────────────────────────────────────────────────
test('verify aggregates sections and gates on errors', () => {
  const dir = migDir({ '20260101_a.ts': GOOD });
  const base = parseArgs(['--migrations-dir', dir, '--deployments', 'api']);
  assert.equal(verify(base, fakeRun()).ready, true);
  const bad = verify(base, fakeRun({ 'rollout undo': { status: 1 } }));
  assert.equal(bad.ready, false);
  assert.deepEqual(
    bad.sections.map((s) => s.name),
    ['Rollback targets', 'Migrations']
  );
});

test('--first-deploy downgrades a missing rollback target to a warning', () => {
  const dir = migDir({ '20260101_a.ts': GOOD });
  const only = 'REVISION  CHANGE-CAUSE\n5         <none>\n';
  const run = () => fakeRun({ 'rollout history deployment/api -n': { stdout: only } });
  const args = ['--migrations-dir', dir, '--deployments', 'api'];
  assert.equal(verify(parseArgs(args), run()).ready, false);
  const first = verify(parseArgs([...args, '--first-deploy']), run());
  assert.equal(first.ready, true);
  assert.equal(first.summary.warnings, 1);
});

test('--new-flags requires --flags-file', () => {
  const dir = migDir({ '20260101_a.ts': GOOD });
  const r = verify(parseArgs(['--skip-cluster', '--migrations-dir', dir, '--new-flags', 'x']));
  assert.equal(r.ready, false);
});

test('argument validation rejects injection-shaped input', () => {
  assert.throws(() => parseArgs(['--namespace', 'a;rm -rf /']));
  assert.throws(() => parseArgs(['--deployments', 'api,$(id)']));
  assert.throws(() => parseArgs(['--format', 'xml']));
  assert.throws(() => parseArgs(['--bogus']));
  assert.throws(() => parseArgs(['--namespace']));
});

test('CLI exit codes, output file and strict mode', () => {
  const dir = migDir({
    '20260101_empty.ts': 'export async function up() {}\nexport async function down() {}\n',
  });
  const out = path.join(dir, 'report.json');
  const quiet = (args) => {
    const w = process.stdout.write;
    const e = console.error;
    process.stdout.write = () => true;
    console.error = () => {};
    try {
      return main(args, fakeRun());
    } finally {
      process.stdout.write = w;
      console.error = e;
    }
  };
  assert.equal(
    quiet(['--skip-cluster', '--migrations-dir', dir, '--format', 'json', '--output', out]),
    0
  );
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).summary.warnings, 1);
  assert.equal(quiet(['--skip-cluster', '--strict', '--migrations-dir', dir]), 1);
  assert.equal(quiet(['--nope']), 2);
});
