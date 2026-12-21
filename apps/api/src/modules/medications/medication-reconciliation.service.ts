import { Types } from 'mongoose';
import logger from '@api/utils/logger';
import {
  IMedicationHistory,
  MedicationHistoryModel,
  MedicationRecordSource,
  normalizeDrugName,
} from './medication-history.model';

export type StalePolicy = 'reject' | 'skip';

export interface ReconcileMedicationItem {
  id?: string | undefined;
  medicationName: string;
  rxCui?: string | undefined;
  dosage: string;
  frequency: string;
  startDate?: string | Date | undefined;
  endDate?: string | Date | undefined;
  active?: boolean | undefined;
  source?: MedicationRecordSource | undefined;
  sourceUpdatedAt?: string | Date | undefined;
  expectedVersion?: number | undefined;
  interactionWarnings?: string[] | undefined;
}

export interface ReconcileMedicationsInput {
  clinicId: string;
  patientId: string;
  actorId: string;
  encounterId?: string | undefined;
  prescribingDoctorId?: string | undefined;
  items: ReconcileMedicationItem[];
  onStale?: StalePolicy | undefined;
}

export interface ReconcileMedicationsResult {
  records: IMedicationHistory[];
  summary: {
    created: number;
    updated: number;
    deduplicated: number;
    staleSkipped: number;
  };
}

export type MedicationConflictReason =
  | 'STALE_VERSION'
  | 'STALE_TIMESTAMP'
  | 'CONCURRENT_MODIFICATION'
  | 'CONFLICTING_BATCH_VERSIONS';

export class MedicationConflictError extends Error {
  readonly statusCode = 409;
  readonly reason: MedicationConflictReason;

  constructor(message: string, reason: MedicationConflictReason) {
    super(message);
    this.name = 'MedicationConflictError';
    this.reason = reason;
  }
}

export class MedicationValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'MedicationValidationError';
  }
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

function parseOptionalDate(value: string | Date | undefined, fieldName: string): Date | undefined {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new MedicationValidationError(`Invalid ${fieldName}`);
  }
  return date;
}

function requireValidObjectId(value: string, fieldName: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(value)) {
    throw new MedicationValidationError(`Invalid ${fieldName}`);
  }
  return new Types.ObjectId(value);
}

interface NormalizedBatchItem {
  item: ReconcileMedicationItem;
  normalizedName: string;
  rxCui?: string | undefined;
  sourceUpdatedAt?: Date | undefined;
  startDate: Date;
  endDate?: Date | undefined;
}

export class MedicationReconciliationService {
  private readonly patientLocks = new Map<string, Promise<void>>();

  /**
   * Reconciles a batch of medication records for a clinic-scoped patient.
   * Serializes per-(clinic, patient) in-process and enforces optimistic
   * version/timestamp checks plus a partial unique DB index to prevent
   * duplicate records or stale overwrites under concurrency.
   */
  async reconcile(input: ReconcileMedicationsInput): Promise<ReconcileMedicationsResult> {
    const clinicObjectId = requireValidObjectId(input.clinicId, 'clinicId');
    const patientObjectId = requireValidObjectId(input.patientId, 'patientId');
    const actorObjectId = requireValidObjectId(input.actorId, 'actorId');
    const encounterObjectId = input.encounterId
      ? requireValidObjectId(input.encounterId, 'encounterId')
      : new Types.ObjectId();
    const doctorObjectId = input.prescribingDoctorId
      ? requireValidObjectId(input.prescribingDoctorId, 'prescribingDoctorId')
      : actorObjectId;

    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new MedicationValidationError('At least one medication item is required');
    }

    const onStale: StalePolicy = input.onStale ?? 'reject';
    const { deduplicatedItems, deduplicatedCount } = this.deduplicateBatch(input.items);

    const lockKey = `${input.clinicId}:${input.patientId}`;
    return this.withPatientLock(lockKey, async () => {
      const records: IMedicationHistory[] = [];
      let created = 0;
      let updated = 0;
      let staleSkipped = 0;

      for (const entry of deduplicatedItems) {
        const outcome = await this.reconcileSingle({
          clinicId: clinicObjectId,
          patientId: patientObjectId,
          actorId: actorObjectId,
          encounterId: encounterObjectId,
          prescribingDoctorId: doctorObjectId,
          entry,
          onStale,
        });

        if (outcome.action === 'skipped') {
          staleSkipped += 1;
          continue;
        }
        if (outcome.action === 'created') created += 1;
        if (outcome.action === 'updated') updated += 1;
        records.push(outcome.record);
      }

      logger.info(
        {
          event: 'medication_reconciliation_completed',
          clinicId: input.clinicId,
          created,
          updated,
          deduplicated: deduplicatedCount,
          staleSkipped,
        },
        'Medication reconciliation completed'
      );

      return {
        records,
        summary: {
          created,
          updated,
          deduplicated: deduplicatedCount,
          staleSkipped,
        },
      };
    });
  }

  /**
   * Lists active clinic-scoped medications for a patient.
   */
  async listPatientMedications(clinicId: string, patientId: string): Promise<IMedicationHistory[]> {
    const clinicObjectId = requireValidObjectId(clinicId, 'clinicId');
    const patientObjectId = requireValidObjectId(patientId, 'patientId');

    return MedicationHistoryModel.find({
      clinicId: clinicObjectId,
      patientId: patientObjectId,
      active: true,
    })
      .sort({ startDate: -1 })
      .lean() as unknown as Promise<IMedicationHistory[]>;
  }

  private deduplicateBatch(items: ReconcileMedicationItem[]): {
    deduplicatedItems: NormalizedBatchItem[];
    deduplicatedCount: number;
  } {
    const byKey = new Map<string, NormalizedBatchItem>();
    const rxCuiToKey = new Map<string, string>();
    let deduplicatedCount = 0;

    for (const raw of items) {
      if (!raw || typeof raw.medicationName !== 'string' || !raw.medicationName.trim()) {
        throw new MedicationValidationError('medicationName is required for every item');
      }
      if (typeof raw.dosage !== 'string' || !raw.dosage.trim()) {
        throw new MedicationValidationError('dosage is required for every item');
      }
      if (typeof raw.frequency !== 'string' || !raw.frequency.trim()) {
        throw new MedicationValidationError('frequency is required for every item');
      }

      const normalizedName = normalizeDrugName(raw.medicationName);
      const rxCui = raw.rxCui?.trim() || undefined;
      const sourceUpdatedAt = parseOptionalDate(raw.sourceUpdatedAt, 'sourceUpdatedAt');
      const startDate = parseOptionalDate(raw.startDate, 'startDate') ?? new Date();
      const endDate = parseOptionalDate(raw.endDate, 'endDate');

      if (endDate && endDate.getTime() < startDate.getTime()) {
        throw new MedicationValidationError('endDate cannot precede startDate');
      }
      if (
        raw.expectedVersion !== undefined &&
        (!Number.isInteger(raw.expectedVersion) || raw.expectedVersion < 0)
      ) {
        throw new MedicationValidationError('expectedVersion must be a non-negative integer');
      }

      const candidate: NormalizedBatchItem = {
        item: raw,
        normalizedName,
        rxCui,
        sourceUpdatedAt,
        startDate,
        endDate,
      };

      const existingKey = (rxCui ? rxCuiToKey.get(rxCui.toLowerCase()) : undefined) ?? normalizedName;
      const previous = byKey.get(existingKey);

      if (!previous) {
        byKey.set(existingKey, candidate);
        if (rxCui) {
          rxCuiToKey.set(rxCui.toLowerCase(), existingKey);
        }
        continue;
      }

      deduplicatedCount += 1;

      if (
        previous.item.expectedVersion !== undefined &&
        candidate.item.expectedVersion !== undefined &&
        previous.item.expectedVersion !== candidate.item.expectedVersion
      ) {
        throw new MedicationConflictError(
          'Conflicting expectedVersion values for duplicate drug in reconciliation batch',
          'CONFLICTING_BATCH_VERSIONS'
        );
      }

      const prevTs = previous.sourceUpdatedAt?.getTime() ?? 0;
      const nextTs = candidate.sourceUpdatedAt?.getTime() ?? 0;
      if (nextTs >= prevTs) {
        byKey.set(existingKey, candidate);
        if (rxCui) {
          rxCuiToKey.set(rxCui.toLowerCase(), existingKey);
        }
      }
    }

    return {
      deduplicatedItems: [...byKey.values()],
      deduplicatedCount,
    };
  }

  private async reconcileSingle(params: {
    clinicId: Types.ObjectId;
    patientId: Types.ObjectId;
    actorId: Types.ObjectId;
    encounterId: Types.ObjectId;
    prescribingDoctorId: Types.ObjectId;
    entry: NormalizedBatchItem;
    onStale: StalePolicy;
  }): Promise<
    { action: 'created' | 'updated'; record: IMedicationHistory } | { action: 'skipped' }
  > {
    const { clinicId, patientId, actorId, encounterId, prescribingDoctorId, entry, onStale } = params;
    const { item, normalizedName, rxCui, sourceUpdatedAt, startDate, endDate } = entry;

    const existing = await this.findExistingRecord({
      id: item.id,
      clinicId,
      patientId,
      normalizedName,
      rxCui,
    });

    if (existing) {
      return this.applyConditionalUpdate({
        existing,
        clinicId,
        patientId,
        actorId,
        entry,
        onStale,
      });
    }

    if (item.expectedVersion !== undefined && item.expectedVersion > 0) {
      throw new MedicationConflictError(
        'Cannot update non-existent medication with expectedVersion > 0',
        'STALE_VERSION'
      );
    }

    const now = new Date();
    try {
      const created = await MedicationHistoryModel.create({
        patientId,
        clinicId,
        encounterId,
        prescribingDoctorId,
        medicationName: item.medicationName.trim(),
        normalizedName,
        ...(rxCui ? { rxCui } : {}),
        dosage: item.dosage.trim(),
        frequency: item.frequency.trim(),
        startDate,
        ...(endDate ? { endDate } : {}),
        active: item.active ?? true,
        source: item.source ?? 'reconciled',
        sourceUpdatedAt: sourceUpdatedAt ?? now,
        reconciledAt: now,
        reconciledBy: actorId,
        version: 1,
        interactionWarnings: item.interactionWarnings ?? [],
      });

      return { action: 'created', record: created };
    } catch (err) {
      if (!isDuplicateKeyError(err)) {
        throw err;
      }

      // Another concurrent writer inserted the active record first; reload and reconcile.
      const winner = await this.findExistingRecord({
        id: item.id,
        clinicId,
        patientId,
        normalizedName,
        rxCui,
      });
      if (!winner) {
        throw new MedicationConflictError(
          'Medication record was concurrently modified; please retry',
          'CONCURRENT_MODIFICATION'
        );
      }

      return this.applyConditionalUpdate({
        existing: winner,
        clinicId,
        patientId,
        actorId,
        entry,
        onStale,
      });
    }
  }

  private async findExistingRecord(params: {
    id?: string | undefined;
    clinicId: Types.ObjectId;
    patientId: Types.ObjectId;
    normalizedName: string;
    rxCui?: string | undefined;
  }): Promise<IMedicationHistory | null> {
    const { id, clinicId, patientId, normalizedName, rxCui } = params;
    if (id !== undefined) {
      const recordId = requireValidObjectId(id, 'medicationId');
      return MedicationHistoryModel.findOne({
        _id: recordId,
        patientId,
        clinicId,
      });
    }

    const matchers: Record<string, unknown>[] = [{ normalizedName }];
    if (rxCui) {
      matchers.push({ rxCui });
    }

    return MedicationHistoryModel.findOne({
      patientId,
      clinicId,
      active: true,
      $or: matchers,
    });
  }

  private async applyConditionalUpdate(params: {
    existing: IMedicationHistory;
    clinicId: Types.ObjectId;
    patientId: Types.ObjectId;
    actorId: Types.ObjectId;
    entry: NormalizedBatchItem;
    onStale: StalePolicy;
  }): Promise<
    { action: 'updated'; record: IMedicationHistory } | { action: 'skipped' }
  > {
    const { existing, clinicId, patientId, actorId, entry, onStale } = params;
    const { item, normalizedName, rxCui, sourceUpdatedAt, startDate, endDate } = entry;

    const currentVersion = typeof existing.version === 'number' ? existing.version : 0;

    if (item.expectedVersion !== undefined && currentVersion !== item.expectedVersion) {
      if (onStale === 'skip') {
        return { action: 'skipped' };
      }
      throw new MedicationConflictError(
        'Medication record has a newer version; refresh before applying changes',
        'STALE_VERSION'
      );
    }

    const existingUpdatedAt = existing.sourceUpdatedAt ?? existing.updatedAt;
    if (
      sourceUpdatedAt &&
      existingUpdatedAt &&
      sourceUpdatedAt.getTime() < new Date(existingUpdatedAt).getTime()
    ) {
      if (onStale === 'skip') {
        return { action: 'skipped' };
      }
      throw new MedicationConflictError(
        'Stale medication record rejected because a newer update exists',
        'STALE_TIMESTAMP'
      );
    }

    const now = new Date();
    const effectiveSourceUpdatedAt = sourceUpdatedAt ?? now;

    const atomicFilter: Record<string, unknown> = {
      _id: existing._id,
      patientId,
      clinicId,
      version: currentVersion,
    };

    if (sourceUpdatedAt) {
      atomicFilter.$or = [
        { sourceUpdatedAt: { $exists: false } },
        { sourceUpdatedAt: null },
        { sourceUpdatedAt: { $lte: sourceUpdatedAt } },
      ];
    }

    const updateSet: Record<string, unknown> = {
      medicationName: item.medicationName.trim(),
      normalizedName,
      dosage: item.dosage.trim(),
      frequency: item.frequency.trim(),
      startDate,
      active: item.active ?? existing.active,
      source: item.source ?? 'reconciled',
      sourceUpdatedAt: effectiveSourceUpdatedAt,
      reconciledAt: now,
      reconciledBy: actorId,
    };
    if (rxCui) updateSet.rxCui = rxCui;
    if (endDate) updateSet.endDate = endDate;
    if (item.interactionWarnings !== undefined) {
      updateSet.interactionWarnings = item.interactionWarnings;
    }

    const updated = await MedicationHistoryModel.findOneAndUpdate(
      atomicFilter,
      {
        $set: updateSet,
        $inc: { version: 1 },
      },
      { new: true, runValidators: true }
    );

    if (!updated) {
      if (onStale === 'skip') {
        return { action: 'skipped' };
      }
      throw new MedicationConflictError(
        'Medication record was updated concurrently; refresh and retry',
        'CONCURRENT_MODIFICATION'
      );
    }

    return { action: 'updated', record: updated };
  }

  private async withPatientLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.patientLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.patientLocks.set(key, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.patientLocks.get(key) === chained) {
        this.patientLocks.delete(key);
      }
    }
  }
}

export const medicationReconciliationService = new MedicationReconciliationService();
