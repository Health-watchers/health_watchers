'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseManifests, analyze, main } = require('../pdb-coverage');

const deployment = (name, replicas, extra = '') => `
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ns
spec:
${replicas === null ? '' : `  replicas: ${replicas}\n`}  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      containers:
        - name: c
          image: img:1 # trailing comment
          ports:
            - containerPort: 80
${extra}`;

const pdb = (name, app, budget) => `
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: ${name}
  namespace: ns
spec:
${budget}
  selector:
    matchLabels:
      app: ${app}
`;

const codes = (yaml) =>
  analyze(parseManifests(yaml))
    .findings.map((f) => `${f.code}:${f.subject.split('/').pop()}`)
    .sort();

test('parser reads nested maps, skips sequences and comments', () => {
  const [doc] = parseManifests(deployment('web', 3));
  assert.equal(doc.kind, 'Deployment');
  assert.equal(doc.spec.replicas, 3);
  assert.deepEqual(doc.spec.template.metadata.labels, { app: 'web' });
});

test('parser splits multi-document streams and ignores empty documents', () => {
  const docs = parseManifests(`${deployment('a', 2)}\n---\n---\n${deployment('b', 2)}`);
  assert.equal(docs.length, 2);
});

test('multi-replica workload without a PDB is an error', () => {
  assert.deepEqual(codes(deployment('api', 2)), ['NO_PDB:api']);
});

test('single replica without a PDB is a warning, not an error', () => {
  const r = analyze(parseManifests(deployment('redis', 1)));
  assert.equal(r.summary.errors, 0);
  assert.deepEqual(codes(deployment('redis', 1)), ['SINGLE_REPLICA:redis']);
});

test('omitted replicas defaults to 1', () => {
  assert.deepEqual(codes(deployment('x', null)), ['SINGLE_REPLICA:x']);
});

test('healthy PDB produces no findings', () => {
  const y = deployment('api', 3) + '\n---\n' + pdb('api', 'api', '  minAvailable: 2');
  assert.deepEqual(codes(y), []);
  assert.equal(analyze(parseManifests(y)).summary.covered, 1);
});

test('minAvailable equal to replicas blocks drains', () => {
  const y = deployment('api', 2) + '\n---\n' + pdb('api', 'api', '  minAvailable: 2');
  assert.deepEqual(codes(y), ['PDB_BLOCKS_DRAIN:api']);
});

test('maxUnavailable 0 and percentage budgets are evaluated', () => {
  assert.deepEqual(
    codes(deployment('api', 3) + '\n---\n' + pdb('api', 'api', '  maxUnavailable: 0')),
    ['PDB_BLOCKS_DRAIN:api']
  );
  assert.deepEqual(
    codes(deployment('api', 3) + '\n---\n' + pdb('api', 'api', '  minAvailable: "100%"')),
    ['PDB_BLOCKS_DRAIN:api']
  );
  assert.deepEqual(
    codes(deployment('api', 4) + '\n---\n' + pdb('api', 'api', '  maxUnavailable: "25%"')),
    []
  );
});

test('single replica with minAvailable 1 blocks drains (no extra warning)', () => {
  const y = deployment('w', 1) + '\n---\n' + pdb('w', 'w', '  minAvailable: 1');
  assert.deepEqual(codes(y), ['PDB_BLOCKS_DRAIN:w']);
});

test('PDB with both or neither budget field is unsafe', () => {
  assert.deepEqual(
    codes(
      deployment('api', 2) + '\n---\n' + pdb('api', 'api', '  minAvailable: 1\n  maxUnavailable: 1')
    ),
    ['UNSAFE_PDB:api']
  );
  assert.deepEqual(codes(deployment('api', 2) + '\n---\n' + pdb('api', 'api', '  {}')), [
    'UNSAFE_PDB:api',
  ]);
});

test('orphan PDB is a warning', () => {
  assert.deepEqual(codes(pdb('ghost', 'ghost', '  maxUnavailable: 1')), ['ORPHAN_PDB:ghost']);
});

test('PDB in a different namespace does not cover the workload', () => {
  const other = pdb('api', 'api', '  maxUnavailable: 1').replace(
    'namespace: ns',
    'namespace: other'
  );
  assert.deepEqual(codes(deployment('api', 2) + '\n---\n' + other), [
    'NO_PDB:api',
    'ORPHAN_PDB:api',
  ]);
});

test('HPA minReplicas drives effective replicas', () => {
  const hpa = `
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: api
  namespace: ns
spec:
  scaleTargetRef:
    kind: Deployment
    name: api
  minReplicas: 3
  maxReplicas: 9
`;
  const r = analyze(parseManifests(deployment('api', 1) + '\n---\n' + hpa));
  assert.equal(r.workloads[0].replicas, 3);
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['NO_PDB']
  );
});

test('strategic-merge patch fragments are not treated as workloads', () => {
  const patch = `
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: ns
spec:
  template:
    spec:
      containers:
        - name: sidecar
`;
  assert.equal(analyze(parseManifests(patch)).summary.workloads, 0);
});

test('Secret data never appears in the report', () => {
  const secret = `
apiVersion: v1
kind: Secret
metadata:
  name: s
data:
  password: c3VwZXJzZWNyZXQ=
`;
  const out = JSON.stringify(analyze(parseManifests(secret + '\n---\n' + deployment('a', 1))));
  assert.ok(!out.includes('c3VwZXJzZWNyZXQ='));
});

test('CLI exit codes and strict mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdb-'));
  const write = (n, c) => {
    fs.writeFileSync(path.join(dir, n), c);
    return path.join(dir, n);
  };
  const quiet = (args) => {
    const w = process.stdout.write;
    process.stdout.write = () => true;
    try {
      return main(args);
    } finally {
      process.stdout.write = w;
    }
  };
  try {
    const bad = write('bad.yaml', deployment('api', 2));
    const warn = write('warn.yaml', deployment('r', 1));
    assert.equal(quiet([bad]), 1);
    assert.equal(quiet([warn]), 0);
    assert.equal(quiet(['--strict', warn]), 1);
    assert.equal(quiet([]), 2);
    assert.equal(quiet(['--bogus', warn]), 2);
    const out = path.join(dir, 'report.json');
    quiet(['--format', 'json', '--output', out, warn]);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).summary.warnings, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repository k8s manifests have no PDB coverage errors', () => {
  const k8s = path.resolve(__dirname, '../../../k8s');
  const docs = [];
  const walk = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.ya?ml$/.test(e.name)) docs.push(...parseManifests(fs.readFileSync(f, 'utf8')));
    });
  walk(k8s);
  const errors = analyze(docs).findings.filter((f) => f.severity === 'error');
  assert.deepEqual(errors, []);
});
