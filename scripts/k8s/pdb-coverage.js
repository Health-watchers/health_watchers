#!/usr/bin/env node
/**
 * Kubernetes PodDisruptionBudget (PDB) coverage report.
 *
 * Audits Deployments / StatefulSets for:
 *   - NO_PDB            multi-replica workload that no PDB selects         (error)
 *   - PDB_BLOCKS_DRAIN  PDB that allows zero voluntary disruptions         (error)
 *   - SINGLE_REPLICA    workload with 1 effective replica and no PDB       (warning)
 *   - UNSAFE_PDB        PDB with neither minAvailable nor maxUnavailable,
 *                       or both set (rejected by the API server)           (error)
 *   - ORPHAN_PDB        PDB whose selector matches no workload             (warning)
 *
 * Effective replicas honour HorizontalPodAutoscalers: when an HPA targets a
 * workload, its minReplicas is used (the replica count the cluster is
 * guaranteed to run at), falling back to spec.replicas, then to 1.
 *
 * Input is rendered YAML (raw `k8s/` manifests, or `helm template` output);
 * the script never contacts a cluster and never reads Secret data.
 *
 * Usage:
 *   node scripts/k8s/pdb-coverage.js [--format text|json|markdown]
 *                                    [--strict] [--output <file>] <file|dir>...
 *
 * Exit codes: 0 = no errors (and no warnings with --strict), 1 = findings, 2 = usage error.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet']);

// ── Minimal YAML-subset reader ───────────────────────────────────────────────
// Kubernetes manifests used here only need nested maps and scalars; sequences
// (containers, ports, ...) are skipped without being interpreted. Anything the
// reader cannot understand is ignored rather than guessed at.

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw) {
  const v = raw.trim();
  if (v === '' || v === '~' || v === 'null') return null;
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    return v.slice(1, -1);
  }
  if (/^-?\d+$/.test(v)) return Number(v);
  if (v === 'true') return true;
  if (v === 'false') return false;
  return v;
}

/** Parse one YAML document (a string) into nested plain objects. */
function parseDocument(text) {
  const lines = text
    .split(/\r?\n/)
    .map(stripComment)
    .filter((l) => l.trim() !== '')
    .map((l) => ({ indent: l.match(/^ */)[0].length, text: l.trim() }));

  function parseBlock(start, indent) {
    const obj = {};
    let i = start;
    while (i < lines.length) {
      const { indent: ind, text } = lines[i];
      if (ind < indent) break;
      if (ind > indent || text.startsWith('- ') || text === '-') {
        i++; // opaque sequence item / unexpected nesting: skip
        continue;
      }
      const m = text.match(/^("[^"]*"|'[^']*'|[^:]+?):(?:\s+(.*))?$/);
      if (!m) {
        i++;
        continue;
      }
      const key = m[1].replace(/^["']|["']$/g, '');
      const rest = m[2];
      if (rest === undefined || rest === '' || rest === '|' || rest === '>') {
        const next = lines[i + 1];
        // A "key:" followed by a deeper map (not a sequence) is a nested map.
        if (next && next.indent > indent && !next.text.startsWith('-')) {
          const child = parseBlock(i + 1, next.indent);
          obj[key] = child.value;
          i = child.next;
        } else if (
          next &&
          (next.indent > indent || (next.indent === indent && next.text.startsWith('- ')))
        ) {
          obj[key] = []; // sequence: contents intentionally not interpreted
          i++;
          while (
            i < lines.length &&
            (lines[i].indent > indent ||
              (lines[i].indent === indent && lines[i].text.startsWith('-')))
          ) {
            i++;
          }
        } else {
          obj[key] = null;
          i++;
        }
      } else {
        obj[key] = parseScalar(rest);
        i++;
      }
    }
    return { value: obj, next: i };
  }

  return lines.length ? parseBlock(0, lines[0].indent).value : {};
}

/** Split a multi-document stream on `---` separators and parse each document. */
function parseManifests(text) {
  return text
    .split(/^---\s*$/m)
    .map((d) => d.trim())
    .filter((d) => d !== '')
    .map(parseDocument)
    .filter((d) => d && typeof d === 'object' && d.kind);
}

// ── Analysis ─────────────────────────────────────────────────────────────────

function isMap(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function labelsMatch(selectorLabels, podLabels) {
  const keys = Object.keys(selectorLabels || {});
  if (keys.length === 0) return false; // an empty selector would select everything; flag via caller
  return keys.every((k) => podLabels && String(podLabels[k]) === String(selectorLabels[k]));
}

/** Resolve a minAvailable/maxUnavailable value ("1", 1, "50%") against a replica count. */
function resolveBudget(value, replicas, roundUp) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d+%$/.test(value)) {
    const pct = Number(value.slice(0, -1)) / 100;
    return roundUp ? Math.ceil(pct * replicas) : Math.floor(pct * replicas);
  }
  return null;
}

function analyze(docs) {
  const workloads = [];
  const pdbs = [];
  const hpas = [];

  for (const d of docs) {
    const meta = isMap(d.metadata) ? d.metadata : {};
    const ns = meta.namespace || 'default';
    if (WORKLOAD_KINDS.has(d.kind)) {
      const spec = isMap(d.spec) ? d.spec : {};
      // Strategic-merge patch fragments (no selector) are not real workloads.
      if (!isMap(spec.selector)) continue;
      const tmpl = isMap(spec.template) ? spec.template : {};
      const tmplMeta = isMap(tmpl.metadata) ? tmpl.metadata : {};
      workloads.push({
        kind: d.kind,
        name: meta.name,
        namespace: ns,
        replicas: typeof spec.replicas === 'number' ? spec.replicas : null,
        podLabels: isMap(tmplMeta.labels) ? tmplMeta.labels : {},
      });
    } else if (d.kind === 'PodDisruptionBudget') {
      const spec = isMap(d.spec) ? d.spec : {};
      const sel = isMap(spec.selector) ? spec.selector : {};
      pdbs.push({
        name: meta.name,
        namespace: ns,
        minAvailable: spec.minAvailable ?? null,
        maxUnavailable: spec.maxUnavailable ?? null,
        selector: isMap(sel.matchLabels) ? sel.matchLabels : {},
      });
    } else if (d.kind === 'HorizontalPodAutoscaler') {
      const spec = isMap(d.spec) ? d.spec : {};
      const ref = isMap(spec.scaleTargetRef) ? spec.scaleTargetRef : {};
      hpas.push({
        namespace: ns,
        targetKind: ref.kind,
        targetName: ref.name,
        minReplicas: typeof spec.minReplicas === 'number' ? spec.minReplicas : 1,
      });
    }
  }

  const findings = [];
  const matchedPdbs = new Set();
  const rows = [];

  for (const w of workloads) {
    const hpa = hpas.find(
      (h) => h.namespace === w.namespace && h.targetKind === w.kind && h.targetName === w.name
    );
    const effectiveReplicas = hpa ? hpa.minReplicas : (w.replicas ?? 1);
    const covering = pdbs.filter(
      (p) => p.namespace === w.namespace && labelsMatch(p.selector, w.podLabels)
    );
    covering.forEach((p) => matchedPdbs.add(`${p.namespace}/${p.name}`));

    const ref = `${w.namespace}/${w.kind}/${w.name}`;
    const row = {
      workload: ref,
      replicas: effectiveReplicas,
      hpaManaged: Boolean(hpa),
      pdbs: covering.map((p) => p.name),
    };
    rows.push(row);

    if (covering.length === 0) {
      if (effectiveReplicas >= 2) {
        findings.push({
          severity: 'error',
          code: 'NO_PDB',
          subject: ref,
          message: `${effectiveReplicas} replicas but no PodDisruptionBudget selects its pods; a node drain can evict every replica at once.`,
        });
      } else {
        findings.push({
          severity: 'warning',
          code: 'SINGLE_REPLICA',
          subject: ref,
          message:
            'Single replica without a PodDisruptionBudget: every voluntary disruption causes downtime. Run >= 2 replicas or document the accepted risk.',
        });
      }
      continue;
    }

    let blocked = false;
    for (const p of covering) {
      const pref = `${p.namespace}/PodDisruptionBudget/${p.name}`;
      const hasMin = p.minAvailable !== null;
      const hasMax = p.maxUnavailable !== null;
      if (hasMin === hasMax) {
        findings.push({
          severity: 'error',
          code: 'UNSAFE_PDB',
          subject: pref,
          message: 'Exactly one of minAvailable or maxUnavailable must be set.',
        });
        continue;
      }
      const budget = resolveBudget(
        hasMax ? p.maxUnavailable : p.minAvailable,
        effectiveReplicas,
        !hasMax
      );
      const allowed = budget === null ? null : hasMax ? budget : effectiveReplicas - budget;
      if (allowed !== null && allowed < 1) {
        blocked = true;
        findings.push({
          severity: 'error',
          code: 'PDB_BLOCKS_DRAIN',
          subject: pref,
          message: `Allows 0 voluntary disruptions for ${ref} (${effectiveReplicas} replica(s)); node drains and cluster upgrades will hang.`,
        });
      }
    }

    if (effectiveReplicas < 2 && !blocked) {
      findings.push({
        severity: 'warning',
        code: 'SINGLE_REPLICA',
        subject: ref,
        message:
          'Single replica: a PodDisruptionBudget cannot prevent downtime during voluntary disruptions. Run >= 2 replicas or document the accepted risk.',
      });
    }
  }

  for (const p of pdbs) {
    if (!matchedPdbs.has(`${p.namespace}/${p.name}`)) {
      findings.push({
        severity: 'warning',
        code: 'ORPHAN_PDB',
        subject: `${p.namespace}/PodDisruptionBudget/${p.name}`,
        message: 'Selector matches no Deployment or StatefulSet in the audited manifests.',
      });
    }
  }

  const count = (s) => findings.filter((f) => f.severity === s).length;
  return {
    summary: {
      workloads: workloads.length,
      covered: rows.filter((r) => r.pdbs.length > 0).length,
      pdbs: pdbs.length,
      errors: count('error'),
      warnings: count('warning'),
    },
    workloads: rows,
    findings,
  };
}

// ── Rendering ────────────────────────────────────────────────────────────────

function renderText(report) {
  const s = report.summary;
  const out = [
    'Kubernetes PodDisruptionBudget coverage report',
    `Workloads: ${s.workloads}  Covered by a PDB: ${s.covered}  PDBs: ${s.pdbs}  Errors: ${s.errors}  Warnings: ${s.warnings}`,
    '',
  ];
  for (const f of report.findings) {
    out.push(`[${f.severity.toUpperCase()}] ${f.code} ${f.subject}\n    ${f.message}`);
  }
  if (report.findings.length === 0) out.push('No findings.');
  return out.join('\n') + '\n';
}

function renderMarkdown(report) {
  const s = report.summary;
  const out = [
    '# Kubernetes PodDisruptionBudget coverage',
    '',
    `**${s.covered}/${s.workloads}** workloads covered, ${s.errors} error(s), ${s.warnings} warning(s).`,
    '',
    '| Workload | Replicas | PDB |',
    '| --- | --- | --- |',
    ...report.workloads.map(
      (r) =>
        `| ${r.workload} | ${r.replicas}${r.hpaManaged ? ' (HPA min)' : ''} | ${r.pdbs.join(', ') || '—'} |`
    ),
    '',
  ];
  if (report.findings.length) {
    out.push('| Severity | Code | Subject | Detail |', '| --- | --- | --- | --- |');
    for (const f of report.findings) {
      out.push(`| ${f.severity} | ${f.code} | ${f.subject} | ${f.message} |`);
    }
  }
  return out.join('\n') + '\n';
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function collectFiles(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return [target]; // regular file, or /dev/stdin when piped
  return fs
    .readdirSync(target)
    .sort()
    .flatMap((entry) => {
      const full = path.join(target, entry);
      if (entry === 'node_modules' || entry.startsWith('.')) return [];
      const st = fs.statSync(full);
      if (st.isDirectory()) return collectFiles(full);
      return /\.ya?ml$/.test(entry) ? [full] : [];
    });
}

function main(argv) {
  const opts = { format: 'text', strict: false, output: null, inputs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--strict') opts.strict = true;
    else if (a === '--format') opts.format = argv[++i];
    else if (a === '--output') opts.output = argv[++i];
    else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}`);
      return 2;
    } else opts.inputs.push(a);
  }
  if (!['text', 'json', 'markdown'].includes(opts.format) || opts.inputs.length === 0) {
    console.error(
      'Usage: pdb-coverage.js [--format text|json|markdown] [--strict] [--output <file>] <file|dir>...'
    );
    return 2;
  }

  let docs = [];
  try {
    for (const input of opts.inputs) {
      for (const file of collectFiles(input)) {
        docs = docs.concat(parseManifests(fs.readFileSync(file, 'utf8')));
      }
    }
  } catch (err) {
    console.error(`Failed to read manifests: ${err.message}`);
    return 2;
  }

  const report = analyze(docs);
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

module.exports = { parseManifests, analyze, renderText, renderMarkdown, main };
