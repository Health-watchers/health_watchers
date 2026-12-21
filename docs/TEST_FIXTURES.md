# Synthetic Healthcare Fixtures

`scripts/fixtures/` generates reusable, **fully synthetic** clinics, users, patients,
encounters, invoices and payment records for tests, demos and load-test seeding.

## Usage

```bash
npm run fixtures:generate -- --seed 42 --clinics 2 --patients 10 --encounters 3 --out fixtures.json
```

| Flag           | Default | Limit | Meaning                           |
| -------------- | ------- | ----- | --------------------------------- |
| `--seed`       | 1       | 32bit | Same seed produces identical data |
| `--clinics`    | 1       | 50    | Number of tenant clinics          |
| `--patients`   | 5       | 500   | Patients per clinic               |
| `--encounters` | 2       | 20    | Encounters per patient            |
| `--out`        | stdout  |       | Output file                       |

From code:

```js
const { generateFixtures, validateFixtures } = require('./scripts/fixtures/healthcare-fixtures');
const data = generateFixtures({ seed: 7, clinics: 2 });
validateFixtures(data); // => [] when consistent
```

## Guarantees

- **Referential integrity**: every `patientId`, `encounterId`, `invoiceId` and
  `attendingDoctorId` points at a generated record; an invoice's patient matches its
  encounter's patient; invoice totals equal the sum of line items; payments exist only
  for paid invoices and match the invoice total.
- **Tenant isolation**: every child record carries the same `clinicId` as its parent,
  so no fixture links data across clinics. `validateFixtures` reports violations.
- **No PHI**: names come from fixed lists, emails use the reserved `example.test` domain,
  phone numbers are in the fictional `555-01xx` range, national IDs start with the
  never-issued `000-` prefix, and every record has `synthetic: true`.
- **Exact money**: amounts are decimal strings computed from integer cents.

The output is plain JSON shaped like the Mongoose models. It is not encrypted and does not
set PHI blind-index fields; insert through the models (or the seed script) when you need
those derived fields populated.

Tests: `node --test scripts/fixtures/__tests__/fixtures.test.js`.
