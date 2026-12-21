import { Types } from 'mongoose';
import logger from '@api/utils/logger';
import { emitToClinic } from '@api/realtime/socket';
import { sendMail } from '@api/lib/email.service';
import { UserModel } from '../auth/models/user.model';
import { generatePatientFriendlySummary, isAIServiceAvailable } from '../ai/ai.service';
import { createNotification } from '../notifications/notification.service';
import { CoSignatureService } from './cosignature.service';
import { EncounterModel, type Encounter } from './encounter.model';

export interface CompleteEncounterParams {
  encounterId: string;
  clinicId: string;
  userId: string;
  userRole: string;
  idempotencyKey?: string;
}

export interface CompleteEncounterResult {
  encounter: Encounter & { _id: unknown; clinicId?: unknown };
  summary: string;
  summaryGenerated: boolean;
  notificationSent: boolean;
  replayed: boolean;
}

export interface DischargeSummaryDeps {
  generateSummary?: (encounter: Encounter & { _id: unknown }) => Promise<string>;
  sendNotifications?: (
    encounter: Encounter & { _id: unknown; clinicId?: unknown },
    summary: string
  ) => Promise<boolean>;
  emitCompletedEvent?: (payload: {
    encounterId: string;
    clinicId: string;
    patientId: string;
  }) => void;
}

type EncounterRecord = Encounter & {
  _id: unknown;
  clinicId?: unknown;
  closedAt?: Date;
  dischargeSummary?: string;
  dischargeSummaryGeneratedAt?: Date;
  dischargeNotificationSentAt?: Date;
  completionIdempotencyKey?: string;
};

async function defaultGenerateSummary(encounter: Encounter & { _id: unknown }): Promise<string> {
  if (encounter.patientFriendlySummary) {
    return encounter.patientFriendlySummary;
  }

  if (isAIServiceAvailable()) {
    try {
      return await generatePatientFriendlySummary({
        chiefComplaint: encounter.chiefComplaint,
        soapNotes: encounter.soapNotes,
        diagnosis: encounter.diagnosis,
        prescriptions: encounter.prescriptions,
      });
    } catch {
      // Fall back to deterministic non-AI discharge summary so completion succeeds cleanly.
    }
  }

  const followUpLine = encounter.followUpDate
    ? ` Follow-up scheduled for ${new Date(encounter.followUpDate).toISOString().slice(0, 10)}.`
    : '';
  return `Your visit regarding "${encounter.chiefComplaint}" has been completed.${followUpLine}`;
}

async function defaultSendNotifications(
  encounter: EncounterRecord,
  summary: string
): Promise<boolean> {
  const clinicId = String(encounter.clinicId ?? '');
  const patientUser = await UserModel.findOne({
    patientId: encounter.patientId,
    clinicId: encounter.clinicId,
    role: 'PATIENT',
    isActive: true,
  }).lean<{
    _id: unknown;
    email?: string;
    preferences?: { emailNotifications?: boolean; inAppNotifications?: boolean };
  } | null>();

  if (!patientUser) {
    return false;
  }

  let dispatched = false;
  if (patientUser.preferences?.inAppNotifications !== false) {
    await createNotification({
      userId: String(patientUser._id),
      clinicId,
      type: 'ai_summary_ready',
      title: 'Discharge Summary Ready',
      message: 'Your visit discharge summary is now available in the patient portal.',
      link: '/portal/encounters',
      metadata: {
        encounterId: String(encounter._id),
      },
    });
    dispatched = true;
  }

  if (patientUser.email && patientUser.preferences?.emailNotifications !== false) {
    await sendMail(
      patientUser.email,
      'Your visit discharge summary is ready',
      `Your recent visit has been completed.\n\n${summary}`,
      `<p>Your recent visit has been completed.</p><p>${summary}</p>`
    );
    dispatched = true;
  }

  return dispatched;
}

function defaultEmitCompletedEvent(payload: {
  encounterId: string;
  clinicId: string;
  patientId: string;
}): void {
  try {
    emitToClinic(payload.clinicId, 'encounter:completed', payload);
  } catch {
    // Non-fatal in worker / test environments without an active Socket.IO server.
  }
}

/**
 * Coordinates idempotent encounter completion, discharge summary generation,
 * and patient discharge notifications so retries or concurrent replays never
 * produce duplicate summaries or notifications.
 */
export class DischargeSummaryService {
  private readonly inFlight = new Map<string, Promise<CompleteEncounterResult>>();
  private readonly generateSummary: (encounter: Encounter & { _id: unknown }) => Promise<string>;
  private readonly sendNotifications: (
    encounter: EncounterRecord,
    summary: string
  ) => Promise<boolean>;
  private readonly emitCompletedEvent: (payload: {
    encounterId: string;
    clinicId: string;
    patientId: string;
  }) => void;

  constructor(deps: DischargeSummaryDeps = {}) {
    this.generateSummary = deps.generateSummary ?? defaultGenerateSummary;
    this.sendNotifications = deps.sendNotifications ?? defaultSendNotifications;
    this.emitCompletedEvent = deps.emitCompletedEvent ?? defaultEmitCompletedEvent;
  }

  /**
   * Complete an encounter and ensure its discharge summary and notifications
   * are generated at most once across sequential retries and concurrent replays.
   */
  async completeEncounter(params: CompleteEncounterParams): Promise<CompleteEncounterResult> {
    const { encounterId, clinicId } = params;
    if (!Types.ObjectId.isValid(encounterId)) {
      throw new Error('Invalid encounter ID');
    }

    const flightKey = `${clinicId}:${encounterId}`;
    const existingFlight = this.inFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = this.executeCompletion(params).finally(() => {
      if (this.inFlight.get(flightKey) === promise) {
        this.inFlight.delete(flightKey);
      }
    });

    this.inFlight.set(flightKey, promise);
    return promise;
  }

  private async executeCompletion(
    params: CompleteEncounterParams
  ): Promise<CompleteEncounterResult> {
    const { encounterId, clinicId, userId, userRole, idempotencyKey } = params;

    const existing = await EncounterModel.findOne({
      _id: encounterId,
      clinicId,
      isActive: true,
    }).lean<EncounterRecord | null>();

    if (!existing) {
      throw new Error('Encounter not found');
    }

    if (userRole === 'DOCTOR' && String(existing.attendingDoctorId) !== userId) {
      throw new Error('Forbidden: doctor does not own this encounter');
    }

    if (existing.status === 'cancelled') {
      throw new Error('Cannot complete a cancelled encounter');
    }

    if (!CoSignatureService.canClose(existing)) {
      throw new Error('Encounter requires approved co-signature before completion');
    }

    const alreadyCompleted =
      existing.status === 'closed' || (existing.status as string) === 'completed';

    // Fast path for replays where completion, summary, and notification already finished.
    if (
      alreadyCompleted &&
      existing.dischargeSummary &&
      existing.dischargeNotificationSentAt &&
      (!idempotencyKey ||
        !existing.completionIdempotencyKey ||
        existing.completionIdempotencyKey === idempotencyKey)
    ) {
      logger.info(
        { encounterId, clinicId, replayed: true },
        '[discharge-summary] Encounter completion replay deduplicated'
      );
      return {
        encounter: existing,
        summary: existing.dischargeSummary,
        summaryGenerated: false,
        notificationSent: false,
        replayed: true,
      };
    }

    const now = new Date();
    let transitionedNow = false;
    let current = existing;

    if (!alreadyCompleted) {
      // Atomic status transition ensures only one caller transitions the encounter.
      const transitioned = await EncounterModel.findOneAndUpdate(
        {
          _id: encounterId,
          clinicId,
          isActive: true,
          status: { $nin: ['closed', 'completed', 'cancelled'] },
        },
        {
          $set: {
            status: 'closed',
            closedAt: now,
            ...(idempotencyKey ? { completionIdempotencyKey: idempotencyKey } : {}),
          },
        },
        { new: true }
      ).lean<EncounterRecord | null>();

      if (transitioned) {
        transitionedNow = true;
        current = transitioned;
      } else {
        const reloaded = await EncounterModel.findOne({
          _id: encounterId,
          clinicId,
          isActive: true,
        }).lean<EncounterRecord | null>();
        if (!reloaded) {
          throw new Error('Encounter not found');
        }
        current = reloaded;
      }
    }

    // Generate and persist the discharge summary at most once.
    let summary = current.dischargeSummary;
    let summaryGenerated = false;

    if (!summary) {
      const candidate = await this.generateSummary(current);
      const savedSummaryDoc = await EncounterModel.findOneAndUpdate(
        {
          _id: encounterId,
          clinicId,
          isActive: true,
          $or: [{ dischargeSummary: { $exists: false } }, { dischargeSummary: null }, { dischargeSummary: '' }],
        },
        {
          $set: {
            dischargeSummary: candidate,
            dischargeSummaryGeneratedAt: new Date(),
            ...(!current.patientFriendlySummary ? { patientFriendlySummary: candidate } : {}),
          },
        },
        { new: true }
      ).lean<EncounterRecord | null>();

      if (savedSummaryDoc?.dischargeSummary) {
        current = savedSummaryDoc;
        summary = savedSummaryDoc.dischargeSummary;
        summaryGenerated = true;
      } else {
        const reloaded = await EncounterModel.findOne({
          _id: encounterId,
          clinicId,
          isActive: true,
        }).lean<EncounterRecord | null>();
        summary = reloaded?.dischargeSummary ?? candidate;
        if (reloaded) current = reloaded;
      }
    }

    // Atomically claim the single notification slot before sending.
    let notificationSent = false;
    if (!current.dischargeNotificationSentAt) {
      const claimedForNotification = await EncounterModel.findOneAndUpdate(
        {
          _id: encounterId,
          clinicId,
          isActive: true,
          $or: [
            { dischargeNotificationSentAt: { $exists: false } },
            { dischargeNotificationSentAt: null },
          ],
        },
        { $set: { dischargeNotificationSentAt: new Date() } },
        { new: true }
      ).lean<EncounterRecord | null>();

      if (claimedForNotification) {
        try {
          notificationSent = await this.sendNotifications(claimedForNotification, summary);
          current = claimedForNotification;
        } catch (err) {
          // Release notification claim so a subsequent retry can deliver the notification
          // without regenerating the discharge summary.
          await EncounterModel.updateOne(
            { _id: encounterId, clinicId },
            { $unset: { dischargeNotificationSentAt: 1 } }
          ).catch(() => undefined);
          throw err;
        }
      }
    }

    if (transitionedNow) {
      this.emitCompletedEvent({
        encounterId: String(current._id),
        clinicId,
        patientId: String(current.patientId),
      });
    }

    logger.info(
      {
        encounterId,
        clinicId,
        replayed: !transitionedNow,
        summaryGenerated,
        notificationSent,
      },
      '[discharge-summary] Encounter completion processed'
    );

    return {
      encounter: current,
      summary,
      summaryGenerated,
      notificationSent,
      replayed: !transitionedNow,
    };
  }
}

export const dischargeSummaryService = new DischargeSummaryService();
