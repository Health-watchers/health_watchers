#!/usr/bin/env node
'use strict';

/**
 * Evaluate the Terraform change policy for a pull request.
 *
 * Usage:
 *   node scripts/terraform-policy/check.js --context pr-context.json [--plan plan.json]
 *        [--config policy.json] [--output report.md] [--format markdown|json]
 *
 * pr-context.json: { "changedFiles": ["terraform/..."], "labels": ["..."], "approvals": 0 }
 * plan.json:       output of `terraform show -json <planfile>` (optional)
 *
 * Exit codes: 0 = policy satisfied, 1 = policy violated, 2 = usage/input error.
 */

const fs = require('fs');
const policy = require('./policy');

function parseArgs(argv) {
  const args = { format: 'markdown' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (['--context', '--plan', '--config', '--output', '--format'].includes(arg)) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      args[arg.slice(2)] = value;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.context) throw new Error('--context is required');
  if (!['markdown', 'json'].includes(args.format))
    throw new Error('--format must be markdown or json');
  return args;
}

function readJson(file, what) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${what} ${file}: ${err.code || err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${what} ${file} is not valid JSON`);
  }
}

function readContext(file) {
  const ctx = readJson(file, 'context');
  if (!Array.isArray(ctx.changedFiles) || !ctx.changedFiles.every((f) => typeof f === 'string')) {
    throw new Error('context.changedFiles must be an array of strings');
  }
  if (ctx.labels !== undefined && !Array.isArray(ctx.labels))
    throw new Error('context.labels must be an array');
  return ctx;
}

function main(argv) {
  try {
    const args = parseArgs(argv);
    const config = policy.loadConfig(args.config);
    const ctx = readContext(args.context);
    const findings = policy.classifyChangedFiles(ctx.changedFiles, config);
    if (args.plan) findings.push(...policy.analyzePlan(readJson(args.plan, 'plan'), config));
    const level = policy.overallLevel(findings);
    const gate = policy.evaluateGate(
      level,
      { labels: ctx.labels, approvals: ctx.approvals },
      config
    );
    const output =
      args.format === 'json'
        ? JSON.stringify({ ...gate, findings }, null, 2)
        : policy.renderReport(findings, gate);
    if (args.output) fs.writeFileSync(args.output, output + '\n');
    else process.stdout.write(output + '\n');
    return gate.pass ? 0 : 1;
  } catch (err) {
    process.stderr.write(`terraform-policy: ${err.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main, parseArgs };
