'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const dashDir = path.join(root, 'monitoring/grafana/provisioning/dashboards');
const dash = JSON.parse(
  read('monitoring/grafana/provisioning/dashboards/observability-correlation.json')
);

const IDS = ['requestId', 'traceId', 'auditId', 'paymentId'];
const lokiTargets = dash.panels
  .filter((p) => p.datasource && p.datasource.type === 'loki')
  .flatMap((p) => p.targets.map((t) => ({ panel: p.title, expr: t.expr })));
const textPanels = (type) => dash.panels.filter((p) => p.type === type);

test('dashboard is provisioned in the folder Grafana actually loads, with a unique uid', () => {
  assert.equal(dash.uid, 'hw-observability-correlation');
  const uids = fs
    .readdirSync(dashDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dashDir, f), 'utf8')).uid);
  assert.equal(uids.filter((u) => u === dash.uid).length, 1);
  const titles = fs
    .readdirSync(dashDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dashDir, f), 'utf8')).title);
  assert.equal(titles.filter((t) => t === dash.title).length, 1);
});

test('panel ids are unique and every panel fits the 24-column grid', () => {
  const ids = dash.panels.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of dash.panels) {
    assert.ok(p.gridPos.x >= 0 && p.gridPos.x + p.gridPos.w <= 24, `${p.title} overflows the grid`);
  }
});

test('requestId, traceId, auditId and paymentId are regex textbox variables defaulting to .*', () => {
  for (const id of IDS) {
    const v = dash.templating.list.find((x) => x.name === id);
    assert.ok(v, `missing variable ${id}`);
    assert.equal(v.type, 'textbox');
    assert.equal(v.query, '.*');
  }
});

test('every Loki query is a valid stream selector that filters on all four ids', () => {
  assert.ok(lokiTargets.length >= 6);
  for (const { panel, expr } of lokiTargets) {
    assert.match(expr, /\{namespace=~"\$namespace", app=~"\$service"\}/, `${panel}: selector`);
    for (const id of IDS)
      assert.ok(expr.includes(`${id}=~"$${id}"`), `${panel}: missing ${id} filter`);
    assert.equal(
      (expr.match(/\{/g) || []).length,
      (expr.match(/\}/g) || []).length,
      `${panel}: braces`
    );
    assert.equal(
      (expr.match(/\(/g) || []).length,
      (expr.match(/\)/g) || []).length,
      `${panel}: parens`
    );
    assert.equal((expr.match(/"/g) || []).length % 2, 0, `${panel}: quotes`);
    assert.ok(/\| json/.test(expr), `${panel}: pino logs must be parsed with | json`);
  }
});

test('queries and variables never touch PHI or user-identifying fields', () => {
  const text = JSON.stringify(dash);
  for (const forbidden of [
    'patientId',
    'email',
    'firstName',
    'lastName',
    'ssn',
    'dob',
    'userId',
    'resourceId',
    'ipAddress',
    'password',
    'token',
  ]) {
    assert.ok(
      !new RegExp(forbidden, 'i').test(text.replace(/"description":"[^"]*"/g, '')),
      `dashboard references ${forbidden}`
    );
  }
});

test('datasource references resolve to provisioned datasource uids', () => {
  const provisioned = new Set();
  const dsDir = path.join(root, 'monitoring/grafana/provisioning/datasources');
  for (const f of fs.readdirSync(dsDir)) {
    for (const m of fs.readFileSync(path.join(dsDir, f), 'utf8').matchAll(/^\s+uid:\s*(\S+)/gm))
      provisioned.add(m[1]);
  }
  const used = new Set();
  const walk = (o) => {
    if (o && typeof o === 'object') {
      if (
        o.datasource &&
        typeof o.datasource === 'object' &&
        o.datasource.uid &&
        o.datasource.type !== 'grafana'
      )
        used.add(o.datasource.uid);
      Object.values(o).forEach(walk);
    }
  };
  walk(dash);
  assert.ok(used.has('loki') && used.has('prometheus'));
  for (const uid of used)
    assert.ok(provisioned.has(uid), `datasource uid ${uid} is not provisioned`);
});

test('the application emits exactly the fields and messages the dashboard queries', () => {
  const helper = read('apps/api/src/utils/correlation.ts');
  for (const id of IDS)
    assert.ok(helper.includes(`${id}`), `correlation helper does not emit ${id}`);
  assert.ok(read('apps/api/src/modules/audit/audit.service.ts').includes("'audit event recorded'"));
  assert.ok(read('apps/api/src/modules/audit/audit.service.ts').includes('auditId'));
  assert.ok(
    read('apps/api/src/modules/payments/services/payment-confirmation.service.ts').includes(
      'paymentId'
    )
  );
  assert.ok(
    read('apps/api/src/modules/payments/services/payment-confirmation.service.ts').includes(
      'payment confirmed'
    )
  );
  assert.ok(read('apps/api/src/middlewares/trace-id.middleware.ts').includes('traceId'));
  const joined = lokiTargets.map((t) => t.expr).join('\n');
  assert.ok(joined.includes('|= "audit event recorded"'));
  assert.ok(joined.includes('|= "payment confirmed"'));
});

test('log level label matches the pino formatter (level: "error")', () => {
  assert.ok(read('apps/api/src/utils/logger.ts').includes('level: (label) => ({ level: label })'));
  assert.ok(lokiTargets.some((t) => t.expr.includes('level=~"error|fatal"')));
});

test('Loki derived field turns a pino traceId into a Jaeger link', () => {
  const yml = read('monitoring/grafana/provisioning/datasources/loki.yml');
  const regex = /matcherRegex:\s*'([^']+)'/.exec(yml)[1];
  const line = JSON.stringify({
    level: 'info',
    service: 'api',
    requestId: 'r-1',
    traceId: '0af7651916cd43dd8448eb211c80319c',
    message: 'x',
  });
  assert.equal(new RegExp(regex).exec(line)[1], '0af7651916cd43dd8448eb211c80319c');
  assert.match(yml, /url:\s*'http:\/\/localhost:16686\/trace\/\$\$\{__value\.raw\}'/);
});

test('table and stat panels expose the linkage, with a trace link on traceId', () => {
  const table = textPanels('table')[0];
  assert.ok(table.targets[0].expr.includes('by (requestId, traceId, auditId, paymentId)'));
  const link = table.fieldConfig.overrides.find((o) => o.matcher.options === 'traceId');
  assert.match(link.properties[0].value[0].url, /16686\/trace\//);
  assert.ok(textPanels('stat').length >= 4);
});

test('documentation covers the dashboard', () => {
  const doc = read('docs/OBSERVABILITY.md');
  assert.ok(doc.includes('hw-observability-correlation'));
});
