import type {
  Medication,
  MedicationFrequency,
  ReconciliationEntry,
  ReconciliationStatus,
} from './types';

/** A medication as listed by the patient (or an external/imported source). */
export interface ReportedMedication {
  drugName: string;
  dosage: string;
  frequency: MedicationFrequency;
  updatedAt?: string;
}

function normalise(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function timestampMs(value?: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function deduplicateClinicMedications(medications: readonly Medication[]): Medication[] {
  const byDrug = new Map<string, Medication>();
  for (const medication of medications) {
    if (medication.status !== 'active' && medication.status !== 'on_hold') continue;
    const key = normalise(medication.drugName);
    const existing = byDrug.get(key);
    if (!existing) {
      byDrug.set(key, medication);
      continue;
    }
    const existingTs = timestampMs(existing.updatedAt || existing.createdAt);
    const candidateTs = timestampMs(medication.updatedAt || medication.createdAt);
    if (candidateTs >= existingTs) {
      byDrug.set(key, medication);
    }
  }
  return [...byDrug.values()];
}

function deduplicateReportedMedications(
  medications: readonly ReportedMedication[]
): ReportedMedication[] {
  const byDrug = new Map<string, ReportedMedication>();
  for (const reported of medications) {
    const key = normalise(reported.drugName);
    const existing = byDrug.get(key);
    if (!existing) {
      byDrug.set(key, reported);
      continue;
    }
    const existingTs = timestampMs(existing.updatedAt);
    const candidateTs = timestampMs(reported.updatedAt);
    if (candidateTs >= existingTs) {
      byDrug.set(key, reported);
    }
  }
  return [...byDrug.values()];
}

function noteFor(
  status: ReconciliationStatus,
  clinic?: Medication,
  reported?: ReportedMedication
): string {
  if (status === 'match') return 'Clinic record and patient report agree.';
  if (status === 'dose_mismatch') {
    const clinicDose = clinic ? clinic.dosage : 'unknown';
    const reportedDose = reported ? reported.dosage : 'unknown';
    return `Clinic records ${clinicDose} but the patient reports ${reportedDose}.`;
  }
  if (status === 'missing_in_clinic') {
    return 'Patient reports taking this but it is not on the clinic list — verify before continuing.';
  }
  return 'On the clinic list but not reported by the patient — confirm adherence or stop the order.';
}

/**
 * Medication reconciliation between the clinic's list and the medications the
 * patient reports taking. Pure function — deduplicates both lists (keeping the
 * newest record per normalised drug name) so stale or duplicate entries do not
 * emit conflicting rows.
 */
export function buildReconciliation(
  clinicMedications: readonly Medication[],
  reportedMedications: readonly ReportedMedication[]
): ReconciliationEntry[] {
  const entries: ReconciliationEntry[] = [];
  const inScope = deduplicateClinicMedications(clinicMedications);
  const dedupedReported = deduplicateReportedMedications(reportedMedications);
  const reportedByDrug = new Map<string, ReportedMedication>(
    dedupedReported.map((item) => [normalise(item.drugName), item])
  );
  const matchedReported = new Set<string>();

  inScope.forEach((medication, index) => {
    const drugKey = normalise(medication.drugName);
    const reported = reportedByDrug.get(drugKey);

    if (!reported) {
      entries.push({
        id: `recon-${index}-missing-report`,
        drugName: medication.drugName,
        dosage: medication.dosage,
        frequency: medication.frequency,
        source: 'clinic',
        status: 'missing_in_patient_report',
        note: noteFor('missing_in_patient_report', medication),
      });
      return;
    }

    matchedReported.add(drugKey);
    const sameDose = normalise(reported.dosage) === normalise(medication.dosage);
    const status: ReconciliationStatus = sameDose ? 'match' : 'dose_mismatch';

    entries.push({
      id: `recon-${index}-${status}`,
      drugName: medication.drugName,
      dosage: sameDose ? medication.dosage : `${medication.dosage} → ${reported.dosage}`,
      frequency: medication.frequency,
      source: 'clinic',
      status,
      note: noteFor(status, medication, reported),
    });
  });

  dedupedReported.forEach((reported, index) => {
    if (matchedReported.has(normalise(reported.drugName))) return;
    entries.push({
      id: `recon-reported-${index}`,
      drugName: reported.drugName,
      dosage: reported.dosage,
      frequency: reported.frequency,
      source: 'patient_reported',
      status: 'missing_in_clinic',
      note: noteFor('missing_in_clinic', undefined, reported),
    });
  });

  return entries;
}

/** Count of entries that still need clinician action. */
export function unresolvedCount(entries: readonly ReconciliationEntry[]): number {
  return entries.filter((entry) => entry.status !== 'match').length;
}
