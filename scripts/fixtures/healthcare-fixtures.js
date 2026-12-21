'use strict';

/**
 * Reusable synthetic healthcare fixture generator.
 *
 * Produces clinics, users, patients, encounters, invoices and payment records that
 * are deterministic for a given seed and keep referential integrity and clinic-tenant
 * isolation:
 *
 *   clinic ─┬─ user (doctor)
 *           ├─ patient ── encounter ── invoice ── payment
 *           └─ every child carries the same clinicId as its parent
 *
 * Safety: nothing here is derived from real people. Names come from fixed lists,
 * emails use the reserved `example.test` domain, phone numbers use the fictional
 * 555-01xx range and national IDs use the never-issued 000 area prefix. Every record is
 * flagged `synthetic: true` so it can be filtered out of real data sets.
 *
 * Money is kept as decimal strings computed with integer cents, matching the
 * string-based amounts on the Invoice and Encounter models.
 */

const FIRST_NAMES = ['Ada', 'Ben', 'Cleo', 'Dev', 'Esi', 'Femi', 'Gia', 'Hugo', 'Ines', 'Jon'];
const LAST_NAMES = ['Test', 'Sample', 'Demo', 'Example', 'Mock', 'Fixture', 'Trial', 'Synth'];
const COMPLAINTS = ['Headache', 'Routine check-up', 'Persistent cough', 'Back pain', 'Fatigue'];
const DIAGNOSES = [
  { code: 'R51.9', description: 'Headache, unspecified' },
  { code: 'Z00.00', description: 'General adult medical examination' },
  { code: 'R05.9', description: 'Cough, unspecified' },
  { code: 'M54.9', description: 'Dorsalgia, unspecified' },
  { code: 'R53.83', description: 'Other fatigue' },
];
const CPT_CODES = [
  { code: '99213', description: 'Office visit, established patient', feeCents: 15000 },
  { code: '99203', description: 'Office visit, new patient', feeCents: 22000 },
  { code: '36415', description: 'Venipuncture', feeCents: 1500 },
];
const ENCOUNTER_STATUSES = ['open', 'closed', 'follow-up', 'cancelled'];
const ENCOUNTER_TYPES = ['consultation', 'telemedicine', 'follow-up', 'procedure'];
const INVOICE_STATUSES = ['draft', 'sent', 'paid', 'cancelled'];
const CURRENCIES = ['XLM', 'USDC'];

const LIMITS = { clinics: 50, patientsPerClinic: 500, encountersPerPatient: 20 };

/** mulberry32: tiny, fast, deterministic PRNG. */
function createRng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (list) => list[Math.floor(next() * list.length)],
  };
}

function toMoney(cents) {
  const whole = Math.floor(cents / 100);
  return `${whole}.${String(cents % 100).padStart(2, '0')}`;
}

function pad(value, width) {
  return String(value).padStart(width, '0');
}

/** Valid 24-char hex ids (ObjectId shape): unique per kind + index and stable per seed. */
function makeIdGenerator(seed) {
  const prefix = pad((seed >>> 0).toString(16), 8);
  const kindNumbers = new Map();
  const counters = new Map();
  return (kind) => {
    if (!kindNumbers.has(kind)) kindNumbers.set(kind, kindNumbers.size + 1);
    const n = (counters.get(kind) || 0) + 1;
    counters.set(kind, n);
    return `${prefix}${pad(kindNumbers.get(kind).toString(16), 4)}${pad(n.toString(16), 12)}`;
  };
}

function assertIntegerInRange(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `${name} must be an integer between ${min} and ${max} (received ${value})`
    );
  }
}

/**
 * @param {object} [options]
 * @param {number} [options.seed=1]                  Same seed => identical output.
 * @param {number} [options.clinics=1]
 * @param {number} [options.patientsPerClinic=5]
 * @param {number} [options.encountersPerPatient=2]
 * @param {Date}   [options.referenceDate]           Anchor for generated dates (default 2026-01-01Z).
 */
function generateFixtures(options = {}) {
  const {
    seed = 1,
    clinics: clinicCount = 1,
    patientsPerClinic = 5,
    encountersPerPatient = 2,
    referenceDate = new Date('2026-01-01T00:00:00.000Z'),
  } = options;

  assertIntegerInRange('seed', seed, 0, 0xffffffff);
  assertIntegerInRange('clinics', clinicCount, 1, LIMITS.clinics);
  assertIntegerInRange('patientsPerClinic', patientsPerClinic, 0, LIMITS.patientsPerClinic);
  assertIntegerInRange(
    'encountersPerPatient',
    encountersPerPatient,
    0,
    LIMITS.encountersPerPatient
  );
  if (!(referenceDate instanceof Date) || Number.isNaN(referenceDate.getTime())) {
    throw new TypeError('referenceDate must be a valid Date');
  }

  const rng = createRng(seed);
  const newId = makeIdGenerator(seed);
  const day = 24 * 60 * 60 * 1000;
  const data = { clinics: [], users: [], patients: [], encounters: [], invoices: [], payments: [] };
  let patientSeq = 0;
  let invoiceSeq = 0;

  for (let c = 1; c <= clinicCount; c++) {
    const clinicId = newId('clinic');
    data.clinics.push({
      _id: clinicId,
      name: `Synthetic Clinic ${c}`,
      email: `clinic${c}@example.test`,
      isActive: true,
      synthetic: true,
    });
    const doctorId = newId('user');
    data.users.push({
      _id: doctorId,
      clinicId,
      fullName: `Dr. Synthetic ${c}`,
      email: `doctor${c}@example.test`,
      role: 'DOCTOR',
      synthetic: true,
    });

    for (let p = 1; p <= patientsPerClinic; p++) {
      patientSeq += 1;
      const patientId = newId('patient');
      const birthYear = rng.int(1940, 2020);
      data.patients.push({
        _id: patientId,
        clinicId,
        systemId: `SYN-${pad(patientSeq, 6)}`,
        firstName: rng.pick(FIRST_NAMES),
        lastName: rng.pick(LAST_NAMES),
        dateOfBirth: `${birthYear}-${pad(rng.int(1, 12), 2)}-${pad(rng.int(1, 28), 2)}`,
        sex: rng.pick(['M', 'F', 'O']),
        contactNumber: `555-01${pad(rng.int(0, 99), 2)}`,
        nationalId: `000-00-${pad(patientSeq % 10000, 4)}`,
        address: `${rng.int(1, 999)} Fixture Way`,
        isActive: true,
        synthetic: true,
      });

      for (let e = 1; e <= encountersPerPatient; e++) {
        const encounterId = newId('encounter');
        const encounteredAt = new Date(referenceDate.getTime() - rng.int(1, 365) * day);
        const complaintIndex = rng.int(0, COMPLAINTS.length - 1);
        const cpt = rng.pick(CPT_CODES);
        const units = rng.int(1, 2);
        const totalCents = cpt.feeCents * units;
        const status = rng.pick(ENCOUNTER_STATUSES);
        data.encounters.push({
          _id: encounterId,
          clinicId,
          patientId,
          attendingDoctorId: doctorId,
          type: rng.pick(ENCOUNTER_TYPES),
          status,
          chiefComplaint: COMPLAINTS[complaintIndex],
          diagnosis: [{ ...DIAGNOSES[complaintIndex], isPrimary: true }],
          billing: {
            cptCodes: [
              { code: cpt.code, description: cpt.description, units, fee: toMoney(cpt.feeCents) },
            ],
            billingStatus: status === 'cancelled' ? 'unbilled' : 'billed',
            totalFee: toMoney(totalCents),
          },
          createdAt: encounteredAt.toISOString(),
          synthetic: true,
        });

        if (status === 'cancelled') continue;
        invoiceSeq += 1;
        const invoiceId = newId('invoice');
        const invoiceStatus = rng.pick(INVOICE_STATUSES);
        const currency = rng.pick(CURRENCIES);
        const dueDate = new Date(encounteredAt.getTime() + 30 * day);
        data.invoices.push({
          _id: invoiceId,
          clinicId,
          patientId,
          encounterId,
          invoiceNumber: `INV-SYN-${pad(invoiceSeq, 6)}`,
          lineItems: [
            {
              description: cpt.description,
              quantity: units,
              unitPrice: toMoney(cpt.feeCents),
              total: toMoney(totalCents),
            },
          ],
          subtotal: toMoney(totalCents),
          total: toMoney(totalCents),
          currency,
          status: invoiceStatus,
          dueDate: dueDate.toISOString(),
          stellarMemo: `SYN${pad(invoiceSeq, 6)}`,
          // Well-formed but clearly fake placeholder; never a real funded account.
          stellarDestination: `G${'A'.repeat(55)}`,
          synthetic: true,
        });

        if (invoiceStatus === 'paid') {
          const paidAt = new Date(encounteredAt.getTime() + rng.int(1, 20) * day);
          data.invoices[data.invoices.length - 1].paidAt = paidAt.toISOString();
          data.payments.push({
            _id: newId('payment'),
            clinicId,
            patientId,
            invoiceId,
            amount: toMoney(totalCents),
            assetCode: currency,
            status: 'confirmed',
            memo: `SYN${pad(invoiceSeq, 6)}`,
            confirmedAt: paidAt.toISOString(),
            synthetic: true,
          });
        }
      }
    }
  }
  return data;
}

/**
 * Check referential integrity and tenant isolation of a fixture set.
 * @returns {string[]} human-readable problems (empty when the set is consistent)
 */
function validateFixtures(data) {
  const problems = [];
  const index = (list) => new Map(list.map((row) => [row._id, row]));
  const seen = new Set();
  for (const key of ['clinics', 'users', 'patients', 'encounters', 'invoices', 'payments']) {
    for (const row of data[key] || []) {
      if (!/^[0-9a-f]{24}$/.test(row._id)) problems.push(`${key}: invalid id ${row._id}`);
      if (seen.has(row._id)) problems.push(`${key}: duplicate id ${row._id}`);
      seen.add(row._id);
      if (row.synthetic !== true) problems.push(`${key}/${row._id}: not flagged synthetic`);
    }
  }
  const clinics = index(data.clinics || []);
  const users = index(data.users || []);
  const patients = index(data.patients || []);
  const encounters = index(data.encounters || []);
  const invoices = index(data.invoices || []);

  const link = (kind, row, field, parents, parentName) => {
    const parent = parents.get(row[field]);
    if (!parent) {
      problems.push(`${kind}/${row._id}: ${field} ${row[field]} does not exist in ${parentName}`);
      return undefined;
    }
    if (parent.clinicId !== undefined && parent.clinicId !== row.clinicId) {
      problems.push(`${kind}/${row._id}: crosses clinic boundary via ${field}`);
    }
    return parent;
  };

  for (const row of data.users || []) link('user', row, 'clinicId', clinics, 'clinics');
  for (const row of data.patients || []) link('patient', row, 'clinicId', clinics, 'clinics');
  for (const row of data.encounters || []) {
    link('encounter', row, 'clinicId', clinics, 'clinics');
    link('encounter', row, 'patientId', patients, 'patients');
    link('encounter', row, 'attendingDoctorId', users, 'users');
  }
  for (const row of data.invoices || []) {
    link('invoice', row, 'clinicId', clinics, 'clinics');
    const patient = link('invoice', row, 'patientId', patients, 'patients');
    const encounter = link('invoice', row, 'encounterId', encounters, 'encounters');
    if (patient && encounter && encounter.patientId !== row.patientId) {
      problems.push(`invoice/${row._id}: patient does not match its encounter's patient`);
    }
    const lineTotal = row.lineItems.reduce(
      (sum, item) => sum + Math.round(Number(item.total) * 100),
      0
    );
    if (lineTotal !== Math.round(Number(row.total) * 100)) {
      problems.push(`invoice/${row._id}: total does not equal sum of line items`);
    }
  }
  for (const row of data.payments || []) {
    link('payment', row, 'clinicId', clinics, 'clinics');
    link('payment', row, 'patientId', patients, 'patients');
    const invoice = link('payment', row, 'invoiceId', invoices, 'invoices');
    if (invoice && invoice.status !== 'paid')
      problems.push(`payment/${row._id}: invoice is not paid`);
    if (invoice && invoice.total !== row.amount)
      problems.push(`payment/${row._id}: amount mismatch`);
  }
  return problems;
}

module.exports = { generateFixtures, validateFixtures, createRng, LIMITS };
