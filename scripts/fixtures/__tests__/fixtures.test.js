'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateFixtures, validateFixtures } = require('../healthcare-fixtures');
const { main, parseArgs } = require('../generate');

const clone = (v) => JSON.parse(JSON.stringify(v));

test('is deterministic for a seed and differs across seeds', () => {
  const opts = { seed: 42, clinics: 2, patientsPerClinic: 4, encountersPerPatient: 3 };
  assert.deepEqual(generateFixtures(opts), generateFixtures(opts));
  assert.notDeepEqual(
    generateFixtures(opts).patients,
    generateFixtures({ ...opts, seed: 43 }).patients
  );
});

test('produces the requested counts with referential integrity', () => {
  const data = generateFixtures({
    seed: 7,
    clinics: 3,
    patientsPerClinic: 5,
    encountersPerPatient: 4,
  });
  assert.equal(data.clinics.length, 3);
  assert.equal(data.users.length, 3);
  assert.equal(data.patients.length, 15);
  assert.equal(data.encounters.length, 60);
  assert.ok(data.invoices.length > 0 && data.invoices.length <= 60);
  assert.deepEqual(validateFixtures(data), []);
});

test('keeps every record inside its own clinic (tenant isolation)', () => {
  const data = generateFixtures({
    seed: 3,
    clinics: 3,
    patientsPerClinic: 3,
    encountersPerPatient: 3,
  });
  const patientClinic = new Map(data.patients.map((p) => [p._id, p.clinicId]));
  for (const row of [...data.encounters, ...data.invoices, ...data.payments]) {
    assert.equal(row.clinicId, patientClinic.get(row.patientId));
  }
});

test('data is synthetic and carries no real-looking identifiers', () => {
  const data = generateFixtures({
    seed: 9,
    clinics: 2,
    patientsPerClinic: 10,
    encountersPerPatient: 1,
  });
  for (const rows of Object.values(data)) assert.ok(rows.every((r) => r.synthetic === true));
  assert.ok(data.clinics.every((c) => c.email.endsWith('@example.test')));
  assert.ok(data.users.every((u) => u.email.endsWith('@example.test')));
  assert.ok(data.patients.every((p) => /^555-01\d\d$/.test(p.contactNumber)));
  assert.ok(data.patients.every((p) => p.nationalId.startsWith('000-')));
  assert.ok(data.patients.every((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.dateOfBirth)));
});

test('money is exact decimal strings and totals add up', () => {
  const data = generateFixtures({ seed: 11, patientsPerClinic: 10, encountersPerPatient: 3 });
  for (const inv of data.invoices) {
    assert.match(inv.total, /^\d+\.\d{2}$/);
    assert.equal(inv.subtotal, inv.total);
  }
  for (const payment of data.payments) {
    const invoice = data.invoices.find((i) => i._id === payment.invoiceId);
    assert.equal(invoice.status, 'paid');
    assert.equal(payment.amount, invoice.total);
  }
});

test('handles empty and minimal shapes', () => {
  const none = generateFixtures({ patientsPerClinic: 0 });
  assert.equal(none.patients.length, 0);
  assert.equal(none.encounters.length, 0);
  assert.deepEqual(validateFixtures(none), []);
  const noEncounters = generateFixtures({ encountersPerPatient: 0 });
  assert.equal(noEncounters.invoices.length, 0);
});

test('rejects invalid options', () => {
  assert.throws(() => generateFixtures({ clinics: 0 }), RangeError);
  assert.throws(() => generateFixtures({ clinics: 1.5 }), RangeError);
  assert.throws(() => generateFixtures({ patientsPerClinic: -1 }), RangeError);
  assert.throws(() => generateFixtures({ patientsPerClinic: 100000 }), RangeError);
  assert.throws(() => generateFixtures({ seed: 2 ** 33 }), RangeError);
  assert.throws(() => generateFixtures({ referenceDate: new Date('nope') }), TypeError);
});

test('validator catches orphans, cross-tenant links and bad totals', () => {
  const good = generateFixtures({
    seed: 5,
    clinics: 2,
    patientsPerClinic: 3,
    encountersPerPatient: 3,
  });
  assert.deepEqual(validateFixtures(good), []);

  const orphan = clone(good);
  orphan.encounters[0].patientId = 'f'.repeat(24);
  assert.match(validateFixtures(orphan).join('\n'), /patientId .* does not exist/);

  const crossTenant = clone(good);
  crossTenant.encounters[0].clinicId = crossTenant.clinics[1]._id;
  if (crossTenant.encounters[0].clinicId === good.encounters[0].clinicId) {
    crossTenant.encounters[0].clinicId = crossTenant.clinics[0]._id;
  }
  assert.match(validateFixtures(crossTenant).join('\n'), /crosses clinic boundary/);

  const badTotal = clone(good);
  badTotal.invoices[0].total = '0.01';
  assert.match(validateFixtures(badTotal).join('\n'), /total does not equal/);

  const duplicate = clone(good);
  duplicate.users.push({ ...duplicate.users[0] });
  assert.match(validateFixtures(duplicate).join('\n'), /duplicate id/);

  const real = clone(good);
  delete real.patients[0].synthetic;
  assert.match(validateFixtures(real).join('\n'), /not flagged synthetic/);
});

test('CLI writes validated JSON and rejects bad arguments', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fixtures-')), 'f.json');
  assert.equal(
    main(['--seed', '2', '--clinics', '2', '--patients', '2', '--encounters', '1', '--out', out]),
    0
  );
  const data = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(data.patients.length, 4);
  assert.deepEqual(validateFixtures(data), []);

  const quiet = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(main(['--clinics', 'abc']), 2);
    assert.equal(main(['--bogus']), 2);
    assert.equal(main(['--out']), 2);
    assert.equal(main(['--clinics', '0']), 2);
  } finally {
    process.stderr.write = quiet;
  }
  assert.deepEqual(parseArgs(['--seed', '5']), { options: { seed: 5 }, out: undefined });
});
