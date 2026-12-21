#!/usr/bin/env node
'use strict';

/**
 * Generate synthetic healthcare fixtures.
 *
 * Usage:
 *   node scripts/fixtures/generate.js [--seed 1] [--clinics 1] [--patients 5]
 *        [--encounters 2] [--out fixtures.json]
 *
 * Writes JSON to --out, or to stdout when omitted. Output is synthetic only.
 */

const fs = require('fs');
const { generateFixtures, validateFixtures } = require('./healthcare-fixtures');

const FLAGS = {
  '--seed': 'seed',
  '--clinics': 'clinics',
  '--patients': 'patientsPerClinic',
  '--encounters': 'encountersPerPatient',
};

function parseArgs(argv) {
  const options = {};
  let out;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--out') {
      if (value === undefined) throw new Error('--out requires a value');
      out = value;
      i++;
    } else if (FLAGS[arg]) {
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new Error(`${arg} requires a non-negative integer`);
      }
      options[FLAGS[arg]] = Number(value);
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { options, out };
}

function main(argv) {
  try {
    const { options, out } = parseArgs(argv);
    const data = generateFixtures(options);
    const problems = validateFixtures(data);
    if (problems.length) throw new Error(`generated fixtures are inconsistent: ${problems[0]}`);
    const json = JSON.stringify(data, null, 2) + '\n';
    if (out) fs.writeFileSync(out, json);
    else process.stdout.write(json);
    return 0;
  } catch (err) {
    process.stderr.write(`fixtures: ${err.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main, parseArgs };
