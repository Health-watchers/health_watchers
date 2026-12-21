import { Types } from 'mongoose';
import { LabResultEntry } from './lab-result.model';
import { UserModel } from '../auth/models/user.model';
import { createNotification } from '../notifications/notification.service';
import { emitToClinic, emitToUser } from '@api/realtime/socket';
import { AuditLogModel } from '../audit/audit.model';
import { sendEmail } from '@api/lib/email.service';
import logger from '@api/utils/logger';

interface CriticalValueThreshold {
  parameter: string;
  criticalLow?: number;
  criticalHigh?: number;
}

export interface LabResultInputEntry {
  parameter?: string | null;
  name?: string | null;
  value?: string | number | null;
  unit?: string | null;
  referenceRange?: string | null;
  flag?: LabResultEntry['flag'] | null;
}

// Standard critical value thresholds for common lab tests
const CRITICAL_THRESHOLDS: CriticalValueThreshold[] = [
  { parameter: 'Potassium', criticalLow: 2.5, criticalHigh: 6.5 },
  { parameter: 'Glucose', criticalLow: 40, criticalHigh: 500 },
  { parameter: 'Hemoglobin', criticalLow: 5.0 },
  { parameter: 'Hematocrit', criticalLow: 15 },
  { parameter: 'Platelet Count', criticalLow: 20 },
  { parameter: 'WBC', criticalLow: 2.0, criticalHigh: 30 },
  { parameter: 'Sodium', criticalLow: 120, criticalHigh: 160 },
  { parameter: 'Calcium', criticalLow: 6.5, criticalHigh: 13 },
  { parameter: 'Magnesium', criticalLow: 1.0, criticalHigh: 4.0 },
  { parameter: 'Phosphate', criticalLow: 1.0, criticalHigh: 8.0 },
  { parameter: 'Creatinine', criticalHigh: 10 },
  { parameter: 'BUN', criticalHigh: 100 },
  { parameter: 'Bilirubin', criticalHigh: 10 },
  { parameter: 'INR', criticalHigh: 4.0 },
  { parameter: 'Troponin', criticalHigh: 0.5 },
  { parameter: 'Lactate', criticalHigh: 5.0 },
];

const CRITICAL_FLAGS = new Set(['critical', 'HH', 'LL']);

function resolveParameterName(entry: LabResultInputEntry | null | undefined): string {
  if (!entry || typeof entry !== 'object') return '';
  const raw = entry.parameter ?? entry.name;
  return typeof raw === 'string' ? raw.trim() : '';
}

function formatUnitSuffix(unit: string | null | undefined): string {
  if (typeof unit !== 'string') return '';
  const trimmed = unit.trim();
  return trimmed ? ` ${trimmed}` : '';
}

/**
 * Normalize incoming lab result items so `parameter` is populated from
 * `parameter ?? name` and optional interpretation fields remain safe when absent.
 */
export function normalizeLabResults(
  results: readonly (LabResultInputEntry | null | undefined)[] | null | undefined
): LabResultEntry[] {
  if (!Array.isArray(results)) return [];

  const normalized: LabResultEntry[] = [];
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const parameter = resolveParameterName(item);
    const value = item.value !== null && item.value !== undefined ? String(item.value).trim() : '';
    if (!parameter || !value) continue;

    const entry: LabResultEntry = { parameter, value };
    if (typeof item.name === 'string' && item.name.trim()) entry.name = item.name.trim();
    if (typeof item.unit === 'string' && item.unit.trim()) entry.unit = item.unit.trim();
    if (typeof item.referenceRange === 'string' && item.referenceRange.trim()) {
      entry.referenceRange = item.referenceRange.trim();
    }
    if (typeof item.flag === 'string' && item.flag.trim()) {
      entry.flag = item.flag.trim() as LabResultEntry['flag'];
    }
    normalized.push(entry);
  }
  return normalized;
}

export function detectCriticalValues(
  results: readonly (LabResultEntry | LabResultInputEntry | null | undefined)[] | null | undefined
): {
  isCritical: boolean;
  criticalReason?: string;
} {
  if (!Array.isArray(results) || results.length === 0) {
    return { isCritical: false };
  }

  for (const result of results) {
    if (!result || typeof result !== 'object') continue;

    const paramName = resolveParameterName(result);
    if (!paramName) continue;

    const rawValue =
      result.value !== null && result.value !== undefined ? String(result.value).trim() : '';
    const unitSuffix = formatUnitSuffix(result.unit);

    const threshold = CRITICAL_THRESHOLDS.find(
      (t) => t.parameter.toLowerCase() === paramName.toLowerCase()
    );

    if (threshold && rawValue !== '') {
      const value = parseFloat(rawValue);
      if (Number.isFinite(value)) {
        if (threshold.criticalLow !== undefined && value < threshold.criticalLow) {
          return {
            isCritical: true,
            criticalReason: `${paramName} critically low: ${rawValue}${unitSuffix} (threshold: < ${threshold.criticalLow})`,
          };
        }

        if (threshold.criticalHigh !== undefined && value > threshold.criticalHigh) {
          return {
            isCritical: true,
            criticalReason: `${paramName} critically high: ${rawValue}${unitSuffix} (threshold: > ${threshold.criticalHigh})`,
          };
        }
      }
    }

    // Respect explicit critical flags even when optional unit/referenceRange or
    // threshold definitions are absent.
    const flag = typeof result.flag === 'string' ? result.flag.trim() : '';
    if (flag && CRITICAL_FLAGS.has(flag)) {
      return {
        isCritical: true,
        criticalReason: `${paramName} flagged critical: ${rawValue || 'N/A'}${unitSuffix}`,
      };
    }
  }

  return { isCritical: false };
}

export interface EscalateCriticalLabParams {
  labResult: {
    _id: unknown;
    patientId?: unknown;
    clinicId?: unknown;
    orderedBy?: unknown;
    testName?: string | null;
  };
  criticalReason?: string;
  actorUserId?: string;
  actorClinicId?: string;
}

/**
 * Escalate a critical lab result across notification, Socket.IO, email, and audit channels.
 * Guards against missing/null optional clinician or interpretation fields and isolates
 * individual channel failures so critical alerts are never silently dropped.
 */
export async function escalateCriticalLabResult(params: EscalateCriticalLabParams): Promise<void> {
  const { labResult, actorUserId, actorClinicId } = params;
  const reason = params.criticalReason?.trim() || 'Critical lab value detected';
  const clinicId = labResult.clinicId ? String(labResult.clinicId) : actorClinicId;
  const orderedBy = labResult.orderedBy ? String(labResult.orderedBy) : undefined;
  const testName = labResult.testName?.trim() || 'Lab Test';

  const payload = {
    labResultId: labResult._id,
    patientId: labResult.patientId ? String(labResult.patientId) : undefined,
    reason,
    testName,
  };

  let doctor: { _id?: unknown; email?: string | null } | null = null;
  if (orderedBy) {
    try {
      doctor = (await UserModel.findById(orderedBy).lean()) as {
        _id?: unknown;
        email?: string | null;
      } | null;
    } catch (err) {
      logger.error({ err, labResultId: String(labResult._id) }, 'Failed to load ordering clinician');
    }
  }

  // In-app notification to ordering clinician when available
  if (orderedBy && clinicId) {
    try {
      await createNotification({
        userId: orderedBy as unknown as Types.ObjectId,
        clinicId: clinicId as unknown as Types.ObjectId,
        type: 'lab_result_ready',
        title: 'Critical Lab Result',
        message: `Critical value detected: ${reason}`,
        metadata: { labResultId: labResult._id, isCritical: true },
      });
    } catch (err) {
      logger.error({ err, labResultId: String(labResult._id) }, 'Failed to create critical lab notification');
    }
  }

  // Real-time Socket.IO alerts (clinic worklist always receives alert even if orderedBy is missing)
  try {
    if (orderedBy && doctor) {
      emitToUser(orderedBy, 'lab:critical', payload);
    }
    if (clinicId) {
      emitToClinic(clinicId, 'lab:critical', payload);
    }
  } catch {
    // Socket may not be initialized
  }

  // Email alert when ordering clinician has an email address
  if (doctor?.email) {
    try {
      await sendEmail({
        to: doctor.email,
        subject: `URGENT: Critical Lab Result - ${testName}`,
        html: `<p>A critical lab value has been detected:</p><p><strong>${reason}</strong></p><p>Please review immediately.</p>`,
      });
    } catch (err) {
      logger.error({ err, labResultId: String(labResult._id) }, 'Failed to send critical lab email');
    }
  }

  // Immutable audit entry for critical value escalation
  try {
    await AuditLogModel.create({
      userId: actorUserId,
      clinicId: actorClinicId ?? clinicId,
      action: 'CRITICAL_LAB_RESULT',
      resourceType: 'LabResult',
      resourceId: String(labResult._id),
      outcome: 'SUCCESS',
      metadata: { reason },
    });
  } catch (err) {
    logger.error({ err, labResultId: String(labResult._id) }, 'Failed to write critical lab audit log');
  }
}
