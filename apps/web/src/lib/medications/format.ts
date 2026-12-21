/** Small helpers shared by the medication manager components. */

/** ISO `yyyy-mm-dd` for the given date (defaults to now). */
export function todayIso(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Client-side identifier for records created before the API assigns an _id. */
export function makeId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

/**
 * Decides whether a resolved `medications` query result should be applied to
 * local state. React Query re-resolves the same query key on window focus
 * and retry, handing back a fresh `data` object even when the patient hasn't
 * changed. Applying every such resolution unconditionally wipes out
 * locally-held, never-persisted-to-a-backend edits (a just-added medication,
 * a discontinuation, a dose override) — which is what made their interaction
 * badges disappear after the reload. See #2075.
 */
export function shouldApplyMedicationsResult(
  loadedPatientId: string | null,
  patientId: string
): boolean {
  return loadedPatientId !== patientId;
}
