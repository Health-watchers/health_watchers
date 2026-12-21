'use strict';

/**
 * Terraform plan-change policy.
 *
 * Classifies how risky an infrastructure change is and decides whether the pull request
 * carries the labels and approvals that risk level requires.
 *
 * Two independent signals are combined (the higher level wins):
 *   1. Changed file paths      - always available, no cloud credentials needed.
 *   2. `terraform show -json`  - optional, resource-level analysis of an actual plan.
 *
 * PHI/secret safety: findings only ever contain resource addresses, resource types and
 * attribute NAMES. Planned values (which can include secrets) are inspected in memory for
 * decisions but never copied into findings or reports.
 */

const fs = require('fs');
const path = require('path');

const LEVELS = ['none', 'medium', 'high'];
const rank = (level) => LEVELS.indexOf(level);
const maxLevel = (a, b) => (rank(a) >= rank(b) ? a : b);

function loadConfig(file = path.join(__dirname, 'policy.json')) {
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const key of [
    'labels',
    'approvals',
    'pathRules',
    'statefulResourceTypes',
    'sensitiveResourceTypes',
  ]) {
    if (!config[key]) throw new Error(`policy config is missing "${key}"`);
  }
  return config;
}

function normalizePath(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** First matching rule wins, so config lists specific prefixes before general ones. */
function classifyChangedFiles(files, config) {
  const findings = [];
  for (const raw of files) {
    const file = normalizePath(raw);
    if (file.includes('..')) continue;
    const rule = config.pathRules.find((r) => file.startsWith(r.prefix));
    if (rule) {
      findings.push({ source: 'path', level: rule.level, subject: file, reason: rule.reason });
    }
  }
  return findings;
}

const actionsOf = (change) => (change && Array.isArray(change.actions) ? change.actions : []);
const isDelete = (actions) => actions.includes('delete');
const isReplace = (actions) => actions.includes('delete') && actions.includes('create');
const isUpdate = (actions) => actions.includes('update');

function openToWorld(value) {
  const cidrs = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    for (const [key, v] of Object.entries(node)) {
      if (key === 'cidr_blocks' || key === 'ipv6_cidr_blocks') {
        if (Array.isArray(v)) cidrs.push(...v);
      } else visit(v);
    }
  };
  visit(value);
  return cidrs.includes('0.0.0.0/0') || cidrs.includes('::/0');
}

function iamAllowsEverything(policyJson) {
  let doc;
  try {
    doc = typeof policyJson === 'string' ? JSON.parse(policyJson) : policyJson;
  } catch {
    return false;
  }
  const statements = doc && doc.Statement ? [].concat(doc.Statement) : [];
  const has = (v, wanted) => [].concat(v ?? []).includes(wanted);
  return statements.some((s) => s.Effect === 'Allow' && has(s.Action, '*') && has(s.Resource, '*'));
}

/**
 * @param {object} plan parsed output of `terraform show -json <planfile>`
 */
function analyzePlan(plan, config) {
  if (!plan || !Array.isArray(plan.resource_changes)) {
    throw new Error('not a Terraform plan: expected a "resource_changes" array');
  }
  const stateful = new Set(config.statefulResourceTypes);
  const sensitive = new Set(config.sensitiveResourceTypes);
  const findings = [];
  const add = (level, rc, reason) =>
    findings.push({ source: 'plan', level, subject: rc.address, type: rc.type, reason });

  for (const rc of plan.resource_changes) {
    const change = rc.change || {};
    const actions = actionsOf(change);
    if (!actions.length || actions.every((a) => a === 'no-op' || a === 'read')) continue;
    const before = change.before || {};
    const after = change.after || {};

    if (isReplace(actions)) {
      add(
        stateful.has(rc.type) ? 'high' : 'medium',
        rc,
        stateful.has(rc.type)
          ? 'stateful resource will be destroyed and recreated (data loss risk)'
          : 'resource will be replaced'
      );
    } else if (isDelete(actions)) {
      add(
        stateful.has(rc.type) ? 'high' : 'medium',
        rc,
        stateful.has(rc.type)
          ? 'stateful resource will be destroyed (data loss risk)'
          : 'resource will be destroyed'
      );
    }

    if (isUpdate(actions) || isReplace(actions) || actions.includes('create')) {
      if (before.deletion_protection === true && after.deletion_protection === false) {
        add('high', rc, 'deletion protection is being disabled');
      }
      if (before.storage_encrypted === true && after.storage_encrypted !== true) {
        add('high', rc, 'storage encryption is being disabled');
      }
      if (
        typeof before.backup_retention_period === 'number' &&
        typeof after.backup_retention_period === 'number' &&
        after.backup_retention_period < before.backup_retention_period
      ) {
        add('high', rc, 'backup retention is being reduced');
      }
      if (typeof after.acl === 'string' && /^public-read/.test(after.acl)) {
        add('high', rc, 'resource ACL is public');
      }
      const ingress =
        rc.type === 'aws_security_group'
          ? after.ingress
          : rc.type === 'aws_security_group_rule' && after.type === 'ingress'
            ? after
            : undefined;
      if (
        ingress &&
        openToWorld(ingress) &&
        !openToWorld(before.ingress ?? (before.type === 'ingress' ? before : undefined))
      ) {
        add('high', rc, 'ingress is being opened to 0.0.0.0/0');
      }
      if (
        typeof after.policy === 'string' &&
        iamAllowsEverything(after.policy) &&
        !iamAllowsEverything(before.policy)
      ) {
        add('high', rc, 'policy grants Action "*" on Resource "*"');
      }
    }

    if (sensitive.has(rc.type) && !findings.some((f) => f.subject === rc.address)) {
      add('medium', rc, 'security-sensitive resource changes');
    }
  }
  return findings;
}

function overallLevel(findings) {
  return findings.reduce((level, f) => maxLevel(level, f.level), 'none');
}

function requirementsFor(level, config) {
  if (level === 'none') return { labels: [], approvals: 0 };
  const labels = [config.labels.infrastructure];
  if (level === 'high') labels.push(config.labels.highRisk);
  return { labels, approvals: config.approvals[level] };
}

/**
 * @param {{level: string}} assessment
 * @param {{labels: string[], approvals: number}} pr
 * @returns {{pass: boolean, level: string, required: object, problems: string[]}}
 */
function evaluateGate(level, pr, config) {
  const required = requirementsFor(level, config);
  const have = new Set((pr.labels || []).map((l) => String(l).toLowerCase()));
  const problems = [];
  for (const label of required.labels) {
    if (!have.has(label.toLowerCase())) problems.push(`missing required label \`${label}\``);
  }
  const approvals = Number.isInteger(pr.approvals) ? pr.approvals : 0;
  if (approvals < required.approvals) {
    problems.push(`needs ${required.approvals} approval(s), has ${approvals}`);
  }
  return { pass: problems.length === 0, level, required, problems };
}

/**
 * Count current approvals: the latest decisive review per reviewer, excluding the PR author.
 * Later "CHANGES_REQUESTED" or "DISMISSED" cancels an earlier approval; plain comments don't.
 */
function countApprovals(reviews, author) {
  const latest = new Map();
  for (const review of reviews || []) {
    const user = review.user && review.user.login;
    if (!user || (author && user.toLowerCase() === String(author).toLowerCase())) continue;
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) {
      latest.set(user.toLowerCase(), review.state);
    }
  }
  return [...latest.values()].filter((state) => state === 'APPROVED').length;
}

function renderReport(findings, gate) {
  const icon = gate.pass ? '✅' : '🔴';
  const lines = [
    '## Terraform change policy',
    '',
    `${icon} **Risk level: ${gate.level}** — ${gate.pass ? 'requirements met' : 'requirements not met'}`,
    '',
  ];
  if (gate.level !== 'none') {
    lines.push(
      `Required: labels ${gate.required.labels.map((l) => `\`${l}\``).join(', ')}; ${gate.required.approvals} approval(s).`,
      ''
    );
  }
  if (gate.problems.length) lines.push(...gate.problems.map((p) => `- ❌ ${p}`), '');
  if (findings.length) {
    lines.push('| Level | Source | Subject | Reason |', '| --- | --- | --- | --- |');
    for (const f of findings) {
      lines.push(`| ${f.level} | ${f.source} | \`${f.subject}\` | ${f.reason} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

module.exports = {
  loadConfig,
  classifyChangedFiles,
  analyzePlan,
  overallLevel,
  requirementsFor,
  evaluateGate,
  countApprovals,
  renderReport,
};
