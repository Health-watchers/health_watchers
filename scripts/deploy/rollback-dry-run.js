#!/usr/bin/env node
/**
 * Deployment rollback dry-run verification (#2150).
 *
 * Proves, BEFORE production activation, that a failed release can be undone:
 *
 *   1. Rollback targets  (cluster)  every Deployment has a retained previous
 *      revision that is pinned (not :latest), differs from the live one, and
 *      `kubectl rollout undo --dry-run=server` (or `helm rollback --dry-run`)
 *      is accepted by the API server.
 *   2. Migrations        (static)   every migration file is timestamp-named and
 *      exports a non-empty, non-throwing `down`, so the schema can follow the
 *      code back. Use --since to only require this for migrations newer than
 *      the rollback target.
 *   3. Feature flags     (snapshot) every flag introduced by the release exists
 *      in a snapshot of production flags, fails closed (default: false), and is
 *      not already fully on - so rolling back is a flag flip, not a deploy.
 *
 * Nothing is mutated: only `get`, `rollout history`, `rollout undo --dry-run=server`,
 * `helm history` and `helm rollback --dry-run` are issued. Flag snapshots contain
 * clinic identifiers (tenant data), which are counted but never printed.
 *
 * Usage:
 *   node scripts/deploy/rollback-dry-run.js [options]
 *     --namespace <ns>            Namespace of the workloads (default: health-watchers)
 *     --deployments a,b,c         Deployments to verify (default: api,web,stellar-service)
 *     --context <kube-context>    kubectl context to use
 *     --helm-release <name>       Also verify a Helm release rollback
 *     --skip-cluster              Only run the offline checks (migrations, flags)
 *     --first-deploy              No previous revision yet: downgrade NO_ROLLBACK_TARGET to a warning
 *     --migrations-dir <dir>      default: apps/api/src/migrations
 *     --since <migration-name>    Only require `down` for migrations after this one
 *     --flags-file <json>         Snapshot of production feature flags
 *     --new-flags a,b             Flag keys the candidate release introduces
 *     --format text|json|markdown --output <file> --strict
 *
 * Exit codes: 0 = ready to activate, 1 = blocking findings, 2 = usage error.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REVISION_ANNOTATION = 'deployment.kubernetes.io/revision';
const MIGRATION_NAME = /^(\d{8}|\d{14})_[A-Za-z0-9_]+\.(ts|js)$/;

const finding = (severity, code, subject, message) => ({ severity, code, subject, message });

// ── Migrations ───────────────────────────────────────────────────────────────

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Returns the source of the `down` export's body, or null when there is none. */
function extractDownBody(src) {
  const code = stripComments(src);
  const decl = code.match(
    /export\s+(?:async\s+)?function\s+down\b|export\s+const\s+down\b|exports\.down\s*=|module\.exports\s*=\s*{[^}]*\bdown\b|async\s+down\s*\(/
  );
  if (!decl) return null;
  const rest = code.slice(decl.index);
  const open = rest.indexOf('{', rest.indexOf(')') >= 0 ? rest.indexOf(')') : 0);
  if (open < 0) return '';
  let depth = 0;
  let quote = null;
  for (let i = open; i < rest.length; i++) {
    const c = rest[i];
    if (quote) {
      if (c === '\\')
        i++; // skip escaped character
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
    } else if (c === '{') {
      depth++;
    } else if (c === '}' && --depth === 0) {
      return rest.slice(open + 1, i);
    }
  }
  return rest.slice(open + 1);
}

function checkMigrations(dir, { since } = {}) {
  const findings = [];
  let files;
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => /\.(ts|js)$/.test(f) && !/\.(test|spec)\./.test(f))
      .sort();
  } catch (err) {
    return [
      finding(
        'error',
        'MIGRATIONS_UNREADABLE',
        dir,
        `Cannot read migrations directory: ${err.code || err.message}`
      ),
    ];
  }
  if (files.length === 0) {
    return [finding('error', 'NO_MIGRATIONS', dir, 'No migration files found.')];
  }
  if (since && !files.includes(since)) {
    return [finding('error', 'UNKNOWN_SINCE', since, `--since migration was not found in ${dir}.`)];
  }
  const inScope = since ? files.filter((f) => f > since) : files;

  for (const file of inScope) {
    if (!MIGRATION_NAME.test(file)) {
      findings.push(
        finding(
          'error',
          'BAD_MIGRATION_NAME',
          file,
          'Expected YYYYMMDD[HHmmss]_description.(ts|js) so ordering is deterministic.'
        )
      );
    }
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    const body = extractDownBody(src);
    if (body === null) {
      findings.push(
        finding(
          'error',
          'NO_DOWN',
          file,
          'Migration does not export `down`; the schema cannot be rolled back.'
        )
      );
    } else if (/\bthrow\b/.test(body)) {
      findings.push(
        finding(
          'error',
          'IRREVERSIBLE_DOWN',
          file,
          '`down` throws; the migration is declared irreversible.'
        )
      );
    } else if (body.trim() === '') {
      findings.push(
        finding(
          'warning',
          'EMPTY_DOWN',
          file,
          '`down` is empty: rolling back leaves this migration applied. Confirm the change is backward compatible.'
        )
      );
    }
  }
  return findings;
}

// ── Feature flags ────────────────────────────────────────────────────────────

function checkFeatureFlags(snapshot, newFlags) {
  const findings = [];
  const list = Array.isArray(snapshot)
    ? snapshot
    : snapshot && Array.isArray(snapshot.flags)
      ? snapshot.flags
      : null;
  if (!list) {
    return [
      finding(
        'error',
        'FLAGS_INVALID',
        'flags-file',
        'Expected a JSON array of flags or an object with a `flags` array.'
      ),
    ];
  }
  const byKey = new Map();
  for (const f of list) {
    if (!f || typeof f.key !== 'string') {
      findings.push(
        finding('error', 'FLAG_MALFORMED', 'flags-file', 'A flag entry has no string `key`.')
      );
      continue;
    }
    byKey.set(f.key.toLowerCase(), f);
    const pct = f.rolloutPercentage;
    if (pct !== undefined && (typeof pct !== 'number' || pct < 0 || pct > 100)) {
      findings.push(
        finding(
          'error',
          'FLAG_BAD_ROLLOUT',
          f.key,
          'rolloutPercentage must be a number between 0 and 100.'
        )
      );
    }
    if (f.enabled === false && typeof pct === 'number' && pct > 0 && pct <= 100) {
      findings.push(
        finding(
          'warning',
          'FLAG_AMBIGUOUS',
          f.key,
          `Disabled but rolloutPercentage is ${pct}; it will activate when re-enabled.`
        )
      );
    }
  }

  for (const raw of newFlags) {
    const key = raw.toLowerCase();
    const flag = byKey.get(key);
    if (!flag) {
      findings.push(
        finding(
          'error',
          'FLAG_MISSING',
          key,
          'Flag introduced by this release does not exist in the production snapshot; create it (default: false) before activating.'
        )
      );
      continue;
    }
    if (flag.default === true) {
      findings.push(
        finding(
          'error',
          'FLAG_FAILS_OPEN',
          key,
          'default is true: the new code path is active whenever the flag cannot be read. New flags must default to false.'
        )
      );
    }
    if (flag.enabled === true && flag.rolloutPercentage === 100) {
      findings.push(
        finding(
          'error',
          'FLAG_ALREADY_FULL',
          key,
          'Already enabled for 100% of traffic before activation; there is no gradual rollout or instant flag-off rollback.'
        )
      );
    }
    const overrides = Array.isArray(flag.clinicOverrides) ? flag.clinicOverrides : [];
    const forced = overrides.filter((o) => o && o.enabled === true).length;
    if (forced > 0) {
      findings.push(
        finding(
          'warning',
          'FLAG_CLINIC_OVERRIDES',
          key,
          `${forced} clinic override(s) force this flag on; include them in the rollback flag reset.`
        )
      );
    }
  }
  return findings;
}

// ── Cluster rollback targets ─────────────────────────────────────────────────

function defaultRun(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000 });
  return {
    status: r.status === null ? 1 : r.status,
    stdout: r.stdout || '',
    stderr: r.error ? String(r.error.message) : r.stderr || '',
  };
}

const short = (s) =>
  String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

function imagesOf(podSpecHolder) {
  if (!podSpecHolder) return [];
  const spec =
    podSpecHolder.spec && podSpecHolder.spec.containers
      ? podSpecHolder.spec
      : podSpecHolder.template && podSpecHolder.template.spec
        ? podSpecHolder.template.spec
        : podSpecHolder;
  return ((spec && spec.containers) || []).map((c) => c.image).filter(Boolean);
}

function isPinned(image) {
  if (image.includes('@sha256:')) return true;
  const tag = image.split('/').pop().split(':')[1];
  return Boolean(tag) && tag !== 'latest';
}

function checkDeploymentRollback({ name, namespace, context, run }) {
  const kubectl = (...args) =>
    run('kubectl', [...(context ? ['--context', context] : []), ...args, '-n', namespace]);
  const subject = `${namespace}/deployment/${name}`;
  const findings = [];

  const cur = kubectl('get', 'deployment', name, '-o', 'json');
  if (cur.status !== 0) {
    return [
      finding('error', 'TARGET_UNREADABLE', subject, `kubectl get failed: ${short(cur.stderr)}`),
    ];
  }
  let deployment;
  try {
    deployment = JSON.parse(cur.stdout);
  } catch {
    return [finding('error', 'TARGET_UNREADABLE', subject, 'kubectl returned invalid JSON.')];
  }
  const limit = deployment.spec && deployment.spec.revisionHistoryLimit;
  if (limit === 0) {
    findings.push(
      finding(
        'error',
        'NO_HISTORY_RETAINED',
        subject,
        'revisionHistoryLimit is 0: no previous ReplicaSet is kept, so `rollout undo` has nothing to restore.'
      )
    );
  }
  const currentRevision = Number((deployment.metadata.annotations || {})[REVISION_ANNOTATION]);
  const currentImages = imagesOf(deployment.spec && deployment.spec.template);

  const hist = kubectl('rollout', 'history', `deployment/${name}`);
  const revisions = (hist.stdout.match(/^\s*(\d+)\s/gm) || []).map((l) =>
    Number(l.trim().split(/\s+/)[0])
  );
  const previous = Math.max(
    -1,
    ...revisions.filter((r) => !Number.isNaN(currentRevision) && r < currentRevision)
  );
  if (hist.status !== 0 || previous < 0) {
    findings.push(
      finding(
        'error',
        'NO_ROLLBACK_TARGET',
        subject,
        'No previous revision exists to roll back to.'
      )
    );
    return findings;
  }

  const rev = kubectl(
    'rollout',
    'history',
    `deployment/${name}`,
    `--revision=${previous}`,
    '-o',
    'json'
  );
  let targetImages = [];
  if (rev.status === 0) {
    try {
      targetImages = imagesOf(JSON.parse(rev.stdout));
    } catch {
      /* handled below */
    }
  }
  if (targetImages.length === 0) {
    findings.push(
      finding(
        'warning',
        'TARGET_UNINSPECTABLE',
        subject,
        `Could not read container images of revision ${previous}.`
      )
    );
  } else {
    for (const image of targetImages.filter((i) => !isPinned(i))) {
      findings.push(
        finding(
          'error',
          'UNPINNED_TARGET_IMAGE',
          subject,
          `Revision ${previous} uses unpinned image ${image}; a rollback would not be reproducible.`
        )
      );
    }
    if (
      currentImages.length &&
      [...targetImages].sort().join() === [...currentImages].sort().join()
    ) {
      findings.push(
        finding(
          'warning',
          'NOOP_TARGET',
          subject,
          `Revision ${previous} runs the same images as the live revision; rolling back would not change the code.`
        )
      );
    }
  }

  const undo = kubectl('rollout', 'undo', `deployment/${name}`, '--dry-run=server');
  if (undo.status !== 0) {
    findings.push(
      finding(
        'error',
        'UNDO_DRY_RUN_FAILED',
        subject,
        `kubectl rollout undo --dry-run=server failed: ${short(undo.stderr)}`
      )
    );
  }
  return findings;
}

function checkHelmRollback({ release, namespace, context, run }) {
  const subject = `${namespace}/helm/${release}`;
  const base = [...(context ? ['--kube-context', context] : []), '-n', namespace];
  const hist = run('helm', ['history', release, ...base, '-o', 'json']);
  if (hist.status !== 0)
    return [
      finding(
        'error',
        'HELM_HISTORY_FAILED',
        subject,
        `helm history failed: ${short(hist.stderr)}`
      ),
    ];
  let entries;
  try {
    entries = JSON.parse(hist.stdout);
  } catch {
    return [
      finding('error', 'HELM_HISTORY_FAILED', subject, 'helm history returned invalid JSON.'),
    ];
  }
  const sorted = [...entries].sort((a, b) => b.revision - a.revision);
  const target = sorted
    .slice(1)
    .find((e) => ['superseded', 'deployed'].includes(String(e.status).toLowerCase()));
  if (!target)
    return [
      finding(
        'error',
        'NO_ROLLBACK_TARGET',
        subject,
        'No previously deployed/superseded revision to roll back to.'
      ),
    ];
  const dry = run('helm', ['rollback', release, String(target.revision), '--dry-run', ...base]);
  return dry.status === 0
    ? []
    : [
        finding(
          'error',
          'UNDO_DRY_RUN_FAILED',
          subject,
          `helm rollback --dry-run to revision ${target.revision} failed: ${short(dry.stderr)}`
        ),
      ];
}

// ── Orchestration & rendering ────────────────────────────────────────────────

function verify(opts, run = defaultRun) {
  const sections = [];
  const add = (name, findings) => sections.push({ name, findings });

  if (!opts.skipCluster) {
    const cluster = [];
    for (const name of opts.deployments) {
      cluster.push(
        ...checkDeploymentRollback({ name, namespace: opts.namespace, context: opts.context, run })
      );
    }
    if (opts.helmRelease) {
      cluster.push(
        ...checkHelmRollback({
          release: opts.helmRelease,
          namespace: opts.namespace,
          context: opts.context,
          run,
        })
      );
    }
    add('Rollback targets', cluster);
  }
  add('Migrations', checkMigrations(opts.migrationsDir, { since: opts.since }));
  if (opts.flagsFile || opts.newFlags.length) {
    if (!opts.flagsFile) {
      add('Feature flags', [
        finding('error', 'FLAGS_INVALID', 'flags-file', '--new-flags requires --flags-file.'),
      ]);
    } else {
      try {
        add(
          'Feature flags',
          checkFeatureFlags(JSON.parse(fs.readFileSync(opts.flagsFile, 'utf8')), opts.newFlags)
        );
      } catch (err) {
        add('Feature flags', [
          finding(
            'error',
            'FLAGS_INVALID',
            'flags-file',
            `Cannot read flags snapshot: ${err.code || 'invalid JSON'}`
          ),
        ]);
      }
    }
  }

  if (opts.firstDeploy) {
    for (const f of sections.flatMap((s) => s.findings)) {
      if (f.code === 'NO_ROLLBACK_TARGET') f.severity = 'warning';
    }
  }

  const all = sections.flatMap((s) => s.findings);
  const errors = all.filter((f) => f.severity === 'error').length;
  const warnings = all.length - errors;
  return {
    ready: errors === 0,
    summary: { errors, warnings, sections: sections.length },
    sections,
  };
}

function renderText(report) {
  const out = [
    `Rollback dry-run: ${report.ready ? 'READY to activate' : 'NOT READY - blocking findings'}`,
    '',
  ];
  for (const s of report.sections) {
    const e = s.findings.filter((f) => f.severity === 'error').length;
    out.push(
      `${s.name}: ${s.findings.length === 0 ? 'ok' : `${e} error(s), ${s.findings.length - e} warning(s)`}`
    );
    for (const f of s.findings)
      out.push(`  [${f.severity.toUpperCase()}] ${f.code} ${f.subject}\n      ${f.message}`);
  }
  return out.join('\n') + '\n';
}

function renderMarkdown(report) {
  const out = [`# Rollback dry-run: ${report.ready ? 'ready to activate' : 'NOT ready'}`, ''];
  for (const s of report.sections) {
    out.push(`## ${s.name}`, '');
    if (s.findings.length === 0) out.push('No findings.', '');
    else {
      out.push('| Severity | Code | Subject | Detail |', '| --- | --- | --- | --- |');
      for (const f of s.findings)
        out.push(
          `| ${f.severity} | ${f.code} | ${f.subject} | ${f.message.replace(/\|/g, '\\|')} |`
        );
      out.push('');
    }
  }
  return out.join('\n');
}

function parseArgs(argv) {
  const o = {
    namespace: 'health-watchers',
    deployments: ['api', 'web', 'stellar-service'],
    context: null,
    helmRelease: null,
    skipCluster: false,
    firstDeploy: false,
    migrationsDir: 'apps/api/src/migrations',
    since: null,
    flagsFile: null,
    newFlags: [],
    format: 'text',
    output: null,
    strict: false,
  };
  const list = (v) =>
    String(v)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '--namespace':
        o.namespace = val();
        break;
      case '--deployments':
        o.deployments = list(val());
        break;
      case '--context':
        o.context = val();
        break;
      case '--helm-release':
        o.helmRelease = val();
        break;
      case '--skip-cluster':
        o.skipCluster = true;
        break;
      case '--first-deploy':
        o.firstDeploy = true;
        break;
      case '--migrations-dir':
        o.migrationsDir = val();
        break;
      case '--since':
        o.since = val();
        break;
      case '--flags-file':
        o.flagsFile = val();
        break;
      case '--new-flags':
        o.newFlags = list(val());
        break;
      case '--format':
        o.format = val();
        break;
      case '--output':
        o.output = val();
        break;
      case '--strict':
        o.strict = true;
        break;
      default:
        throw new Error(`Unknown option: ${a}`);
    }
  }
  if (!['text', 'json', 'markdown'].includes(o.format))
    throw new Error(`Unsupported --format ${o.format}`);
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(o.namespace)) throw new Error('Invalid --namespace');
  for (const d of o.deployments)
    if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(d))
      throw new Error(`Invalid deployment name: ${d}`);
  return o;
}

function main(argv, run = defaultRun) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  const report = verify(opts, run);
  const rendered =
    opts.format === 'json'
      ? JSON.stringify(report, null, 2) + '\n'
      : opts.format === 'markdown'
        ? renderMarkdown(report)
        : renderText(report);
  if (opts.output) fs.writeFileSync(opts.output, rendered);
  else process.stdout.write(rendered);
  return report.summary.errors > 0 || (opts.strict && report.summary.warnings > 0) ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = {
  checkMigrations,
  checkFeatureFlags,
  checkDeploymentRollback,
  checkHelmRollback,
  extractDownBody,
  verify,
  parseArgs,
  main,
};
