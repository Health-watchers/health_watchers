#!/usr/bin/env node
'use strict';

/**
 * Review OpenAPI contract changes between two spec snapshots.
 *
 * Usage:
 *   node scripts/api-contract/review.js --base <base.json> --head <head.json>
 *        [--format markdown|json] [--output <file>] [--fail-on-breaking]
 *
 * Exit codes: 0 = ok, 1 = breaking changes found with --fail-on-breaking,
 * 2 = usage or input error.
 */

const fs = require('fs');
const { diffOpenApi, renderMarkdown } = require('./diff');

function parseArgs(argv) {
  const args = { format: 'markdown', failOnBreaking: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fail-on-breaking') args.failOnBreaking = true;
    else if (['--base', '--head', '--format', '--output'].includes(arg)) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      args[arg.slice(2)] = value;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.base || !args.head) throw new Error('--base and --head are required');
  if (!['markdown', 'json'].includes(args.format))
    throw new Error('--format must be markdown or json');
  return args;
}

function loadSpec(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${err.code || err.message}`);
  }
  try {
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== 'object' || typeof doc.paths !== 'object') {
      throw new Error('missing "paths" object');
    }
    return doc;
  } catch (err) {
    throw new Error(`${file} is not a valid OpenAPI JSON document: ${err.message}`);
  }
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
    const result = diffOpenApi(loadSpec(args.base), loadSpec(args.head));
    const output =
      args.format === 'json'
        ? JSON.stringify(
            { breaking: result.breaking, warnings: result.warnings, info: result.info },
            null,
            2
          )
        : renderMarkdown(result);
    if (args.output) fs.writeFileSync(args.output, output + '\n');
    else process.stdout.write(output + '\n');
    return args.failOnBreaking && result.breaking.length > 0 ? 1 : 0;
  } catch (err) {
    process.stderr.write(`api-contract: ${err.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main, parseArgs };
