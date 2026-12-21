'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const policy = require('../policy');
const { main, parseArgs } = require('../check');

const config = policy.loadConfig();
const rc = (address, type, actions, before = null, after = null) => ({
  address,
  type,
  change: { actions, before, after },
});
const plan = (...changes) => ({ format_version: '1.2', resource_changes: changes });
const levelOf = (p) => policy.overallLevel(policy.analyzePlan(p, config));

test('config is complete and path rules are ordered specific-before-general', () => {
  assert.equal(config.labels.highRisk, 'high-risk-infra');
  const prefixes = config.pathRules.map((r) => r.prefix);
  assert.ok(
    prefixes.indexOf('terraform/modules/database/') < prefixes.indexOf('terraform/modules/')
  );
  assert.ok(
    prefixes.indexOf('terraform/environments/production/') <
      prefixes.indexOf('terraform/environments/')
  );
  assert.throws(() => policy.loadConfig(path.join(__dirname, 'nope.json')));
});

test('file paths: unrelated changes are none, terraform changes are classified', () => {
  const level = (files) => policy.overallLevel(policy.classifyChangedFiles(files, config));
  assert.equal(level(['apps/api/src/app.ts', 'README.md']), 'none');
  assert.equal(level(['terraform/environments/dev/main.tf']), 'medium');
  assert.equal(level(['terraform/modules/logging/main.tf']), 'medium');
  assert.equal(level(['terraform/README.md']), 'medium');
  assert.equal(level(['terraform/environments/production/main.tf']), 'high');
  assert.equal(level(['terraform/modules/database/main.tf', 'README.md']), 'high');
  assert.equal(level(['terraform/bootstrap/main.tf']), 'high');
  assert.equal(level(['./terraform\\modules\\secrets\\main.tf']), 'high');
  assert.equal(level(['terraform/../apps/x.ts']), 'none');
  assert.equal(level([]), 'none');
});

test('plan: no-op and read changes are ignored', () => {
  assert.equal(
    levelOf(plan(rc('a.b', 'aws_docdb_cluster', ['no-op']), rc('c.d', 'aws_s3_bucket', ['read']))),
    'none'
  );
  assert.equal(levelOf(plan()), 'none');
});

test('plan: destroying or replacing stateful resources is high risk', () => {
  assert.equal(
    levelOf(plan(rc('aws_docdb_cluster.main', 'aws_docdb_cluster', ['delete']))),
    'high'
  );
  assert.equal(
    levelOf(plan(rc('aws_docdb_cluster.main', 'aws_docdb_cluster', ['delete', 'create']))),
    'high'
  );
  assert.equal(
    levelOf(plan(rc('aws_docdb_cluster.main', 'aws_docdb_cluster', ['create', 'delete']))),
    'high'
  );
});

test('plan: destroying stateless resources is medium, creating is none', () => {
  assert.equal(levelOf(plan(rc('aws_lb.x', 'aws_lb', ['delete']))), 'medium');
  assert.equal(levelOf(plan(rc('aws_lb.x', 'aws_lb', ['delete', 'create']))), 'medium');
  assert.equal(levelOf(plan(rc('aws_lb.x', 'aws_lb', ['create'], null, { name: 'x' }))), 'none');
  assert.equal(
    levelOf(plan(rc('aws_lb.x', 'aws_lb', ['update'], { name: 'x' }, { name: 'y' }))),
    'none'
  );
});

test('plan: weakening protections is high risk', () => {
  const cases = [
    [{ deletion_protection: true }, { deletion_protection: false }, /deletion protection/],
    [{ storage_encrypted: true }, { storage_encrypted: false }, /encryption/],
    [{ storage_encrypted: true }, {}, /encryption/],
    [{ backup_retention_period: 35 }, { backup_retention_period: 1 }, /backup retention/],
    [{ acl: 'private' }, { acl: 'public-read' }, /ACL is public/],
  ];
  for (const [before, after, reason] of cases) {
    const findings = policy.analyzePlan(
      plan(rc('x.y', 'aws_db_instance', ['update'], before, after)),
      config
    );
    assert.equal(policy.overallLevel(findings), 'high', JSON.stringify(after));
    assert.match(findings.map((f) => f.reason).join(), reason);
  }
  assert.equal(
    levelOf(
      plan(
        rc(
          'x.y',
          'aws_db_instance',
          ['update'],
          { backup_retention_period: 7 },
          { backup_retention_period: 35 }
        )
      )
    ),
    'none'
  );
});

test('plan: opening ingress to the internet or wildcard IAM is high risk', () => {
  const open = [{ from_port: 443, cidr_blocks: ['0.0.0.0/0'] }];
  const closed = [{ from_port: 443, cidr_blocks: ['10.0.0.0/16'] }];
  assert.equal(
    levelOf(
      plan(rc('sg.a', 'aws_security_group', ['update'], { ingress: closed }, { ingress: open }))
    ),
    'high'
  );
  assert.equal(
    levelOf(
      plan(
        rc('sg.a', 'aws_security_group', ['create'], null, {
          ingress: [{ ipv6_cidr_blocks: ['::/0'] }],
        })
      )
    ),
    'high'
  );
  // Already open before: only the generic sensitive-resource flag applies.
  assert.equal(
    levelOf(
      plan(rc('sg.a', 'aws_security_group', ['update'], { ingress: open }, { ingress: open }))
    ),
    'medium'
  );
  assert.equal(
    levelOf(
      plan(rc('sg.a', 'aws_security_group', ['update'], { ingress: open }, { ingress: closed }))
    ),
    'medium'
  );
  assert.equal(
    levelOf(
      plan(
        rc('r.a', 'aws_security_group_rule', ['create'], null, {
          type: 'ingress',
          cidr_blocks: ['0.0.0.0/0'],
        })
      )
    ),
    'high'
  );
  const wildcard = JSON.stringify({ Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] });
  const scoped = JSON.stringify({
    Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/*' }],
  });
  assert.equal(
    levelOf(
      plan(rc('p.a', 'aws_iam_policy', ['update'], { policy: scoped }, { policy: wildcard }))
    ),
    'high'
  );
  assert.equal(
    levelOf(plan(rc('p.a', 'aws_iam_policy', ['update'], { policy: scoped }, { policy: scoped }))),
    'medium'
  );
  assert.equal(
    levelOf(
      plan(rc('p.a', 'aws_iam_policy', ['update'], { policy: scoped }, { policy: '{not json' }))
    ),
    'medium'
  );
});

test('plan: malformed plans are rejected', () => {
  assert.throws(() => policy.analyzePlan(null, config), /not a Terraform plan/);
  assert.throws(() => policy.analyzePlan({}, config), /resource_changes/);
  assert.throws(() => policy.analyzePlan({ resource_changes: 'x' }, config), /resource_changes/);
  assert.equal(
    levelOf(
      plan({ address: 'a', type: 'b' }, { address: 'c', type: 'd', change: { actions: 'x' } })
    ),
    'none'
  );
});

test('findings and reports never contain planned values', () => {
  const secret = 'SuperSecretPassword!123';
  const findings = policy.analyzePlan(
    plan(
      rc(
        'aws_docdb_cluster.main',
        'aws_docdb_cluster',
        ['update'],
        { master_password: secret, deletion_protection: true },
        { master_password: secret, deletion_protection: false }
      )
    ),
    config
  );
  const gate = policy.evaluateGate(
    policy.overallLevel(findings),
    { labels: [], approvals: 0 },
    config
  );
  assert.ok(findings.length > 0);
  assert.doesNotMatch(
    JSON.stringify({ findings, gate }) + policy.renderReport(findings, gate),
    new RegExp(secret)
  );
});

test('gate: requirements scale with risk level', () => {
  const gate = (level, labels, approvals) =>
    policy.evaluateGate(level, { labels, approvals }, config);
  assert.equal(gate('none', [], 0).pass, true);
  assert.equal(gate('medium', [], 0).pass, false);
  assert.equal(gate('medium', ['infrastructure'], 0).pass, false);
  assert.equal(gate('medium', ['infrastructure'], 1).pass, true);
  assert.equal(gate('high', ['infrastructure'], 2).pass, false);
  assert.equal(gate('high', ['infrastructure', 'high-risk-infra'], 1).pass, false);
  assert.equal(gate('high', ['Infrastructure', 'HIGH-RISK-INFRA'], 2).pass, true);
  assert.deepEqual(gate('high', [], undefined).problems.length, 3);
});

test('countApprovals: latest decisive review per reviewer, author excluded', () => {
  const review = (login, state) => ({ user: { login }, state });
  assert.equal(policy.countApprovals([], 'me'), 0);
  assert.equal(policy.countApprovals(undefined, 'me'), 0);
  assert.equal(policy.countApprovals([review('a', 'APPROVED'), review('b', 'APPROVED')], 'me'), 2);
  assert.equal(policy.countApprovals([review('a', 'APPROVED'), review('a', 'APPROVED')], 'me'), 1);
  assert.equal(
    policy.countApprovals([review('a', 'APPROVED'), review('a', 'CHANGES_REQUESTED')], 'me'),
    0
  );
  assert.equal(policy.countApprovals([review('a', 'APPROVED'), review('a', 'COMMENTED')], 'me'), 1);
  assert.equal(policy.countApprovals([review('a', 'APPROVED'), review('a', 'DISMISSED')], 'me'), 0);
  assert.equal(policy.countApprovals([review('Me', 'APPROVED'), review('a', 'APPROVED')], 'me'), 1);
  assert.equal(
    policy.countApprovals([{ state: 'APPROVED' }, { user: null, state: 'APPROVED' }], 'me'),
    0
  );
});

test('CLI: exit codes for pass, fail and bad input; combines file and plan signals', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-policy-'));
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const out = path.join(dir, 'report.md');
  const ctx = (extra) =>
    write('ctx.json', {
      changedFiles: ['terraform/environments/dev/main.tf'],
      labels: [],
      approvals: 0,
      ...extra,
    });

  assert.equal(
    main(['--context', write('none.json', { changedFiles: ['README.md'] }), '--output', out]),
    0
  );
  assert.match(fs.readFileSync(out, 'utf8'), /Risk level: none/);
  assert.equal(main(['--context', ctx({}), '--output', out]), 1);
  assert.match(fs.readFileSync(out, 'utf8'), /missing required label `infrastructure`/);
  assert.equal(
    main(['--context', ctx({ labels: ['infrastructure'], approvals: 1 }), '--output', out]),
    0
  );

  const destroy = write(
    'plan.json',
    plan(rc('aws_docdb_cluster.main', 'aws_docdb_cluster', ['delete']))
  );
  assert.equal(
    main([
      '--context',
      ctx({ labels: ['infrastructure'], approvals: 1 }),
      '--plan',
      destroy,
      '--output',
      out,
    ]),
    1
  );
  assert.match(fs.readFileSync(out, 'utf8'), /Risk level: high/);
  assert.equal(
    main([
      '--context',
      ctx({ labels: ['infrastructure', 'high-risk-infra'], approvals: 2 }),
      '--plan',
      destroy,
      '--format',
      'json',
      '--output',
      out,
    ]),
    0
  );
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).level, 'high');

  const quiet = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(main([]), 2);
    assert.equal(main(['--bogus']), 2);
    assert.equal(main(['--context']), 2);
    assert.equal(main(['--context', ctx({}), '--format', 'xml']), 2);
    assert.equal(main(['--context', path.join(dir, 'missing.json')]), 2);
    assert.equal(main(['--context', write('bad.json', '{nope')]), 2);
    assert.equal(main(['--context', write('shape.json', { changedFiles: 'x' })]), 2);
    assert.equal(main(['--context', write('shape2.json', { changedFiles: [1] })]), 2);
    assert.equal(main(['--context', write('shape3.json', { changedFiles: [], labels: 'x' })]), 2);
    assert.equal(main(['--context', ctx({}), '--plan', write('notplan.json', {})]), 2);
    assert.equal(
      main(['--context', ctx({}), '--config', path.join(dir, 'missing-config.json')]),
      2
    );
  } finally {
    process.stderr.write = quiet;
  }
  assert.throws(
    () => parseArgs(['--format', 'md', '--context', 'x', '--format', 'xml']),
    /--format/
  );
});
