import { Schema, model, models } from 'mongoose';
import { sanitizeText, sanitizeHtml } from '../../utils/sanitize';
import { ENCOUNTER_STATUSES, type EncounterStatus } from '@health-watchers/types';
import { baseSchema } from '@api/shared';
import { logger } from '../../utils/logger';

export interface VitalSigns {
  bloodPressure?: string;
  heartRate?: number;
  temperature?: number;
  respiratoryRate?: number;
  oxygenSaturation?: number;
  weight?: number;
  height?: number;
}

export interface Diagnosis {
  code: string; // ICD-10 code
  description: string;
  isPrimary?: boolean;
}

export interface Prescription {
  drugName: string;
  genericName?: string;
  dosage: string;
  frequency: string;
  duration: string;
  route: 'oral' | 'topical' | 'injection' | 'inhaled' | 'other';
  instructions?: string;
  prescribedBy: Schema.Types.ObjectId;
  prescribedAt: Date;
  refillsAllowed: number;
  allergyOverride?: { allergyId: string; reason: string };
}

export interface SoapNotes {
  subjective?: string; // Patient's reported symptoms (rich HTML)
  objective?: string; // Physical examination findings (rich HTML)
  assessment?: string; // Doctor's clinical assessment (rich HTML)
  plan?: string; // Treatment plan (rich HTML)
}

export interface CPTCode {
  code: string; // CPT code (e.g., "99213")
  description: string;
  units: number; // Number of times procedure was performed
  fee: string; // Fee in USD (stored as string to avoid floating point issues)
}

export interface BillingInfo {
  cptCodes: CPTCode[];
  billingStatus: 'unbilled' | 'billed' | 'paid' | 'denied';
  insuranceClaimId?: string; // External reference to insurance claim
  totalFee: string; // Total fee in USD
  billedAt?: Date;
  paidAt?: Date;
}

export interface Attachment {
  fileId: string;
  fileName: string;
  fileType: 'PDF' | 'JPEG' | 'PNG' | 'DICOM';
  fileSize: number;
  uploadedBy: Schema.Types.ObjectId;
  uploadedAt: Date;
  storageKey: string;
}
export interface Encounter {
  patientId: Schema.Types.ObjectId;
  attendingDoctorId: Schema.Types.ObjectId;
  encounteredBy?: Schema.Types.ObjectId;
  type?: 'consultation' | 'telemedicine' | 'follow-up' | 'procedure';
  appointmentId?: Schema.Types.ObjectId;
  /** The specific template version used when creating this encounter. */
  templateVersionId?: Schema.Types.ObjectId;
  chiefComplaint: string;
  status: EncounterStatus;
  notes?: string;
  soapNotes?: SoapNotes;
  diagnosis?: Diagnosis[];
  treatmentPlan?: string;
  vitalSigns?: VitalSigns;
  prescriptions?: Prescription[];
  followUpDate?: Date;
  aiSummary?: string;
  patientFriendlySummary?: string;
  dischargeSummary?: string;
  dischargeSummaryGeneratedAt?: Date;
  dischargeNotificationSentAt?: Date;
  completionIdempotencyKey?: string;
  patientNotes?: Array<{ note: string; createdAt: Date }>;
  billing?: BillingInfo;
  attachments?: Attachment[];
  requiresCoSignature?: boolean;
  coSignatureStatus?: 'pending' | 'approved' | 'rejected';
  coSignedBy?: Schema.Types.ObjectId;
  coSignedAt?: Date;
  coSignatureNotes?: string;
  closedAt?: Date;
  // Outcome tracking fields
  outcome?: 'resolved' | 'improved' | 'unchanged' | 'deteriorated' | 'referred' | 'deceased';
  outcomeNotes?: string;
  followUpRequired?: boolean;
  followUpCompleted?: boolean;
  followUpReminderSentAt?: Date;
  followUpEncounterId?: Schema.Types.ObjectId;
  patientAdherence?: 'full' | 'partial' | 'none' | 'unknown';
}

const vitalSignsSchema = new Schema<VitalSigns>(
  {
    bloodPressure: { type: String },
    heartRate: { type: Number },
    temperature: { type: Number },
    respiratoryRate: { type: Number },
    oxygenSaturation: { type: Number },
    weight: { type: Number },
    height: { type: Number },
  },
  { _id: false }
);

const diagnosisSchema = new Schema<Diagnosis>(
  {
    code: { type: String, required: true },
    description: { type: String, required: true },
    isPrimary: { type: Boolean, default: false },
  },
  { _id: false }
);

const prescriptionSchema = new Schema<Prescription>(
  {
    drugName: { type: String, required: true },
    genericName: { type: String },
    dosage: { type: String, required: true },
    frequency: { type: String, required: true },
    duration: { type: String, required: true },
    route: {
      type: String,
      enum: ['oral', 'topical', 'injection', 'inhaled', 'other'],
      required: true,
    },
    instructions: { type: String },
    prescribedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    prescribedAt: { type: Date, default: Date.now },
    refillsAllowed: { type: Number, default: 0 },
    allergyOverride: {
      type: new Schema({ allergyId: String, reason: String }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true }
);

const soapNotesSchema = new Schema<SoapNotes>(
  {
    subjective: { type: String },
    objective: { type: String },
    assessment: { type: String },
    plan: { type: String },
  },
  { _id: false }
);

const cptCodeSchema = new Schema<CPTCode>(
  {
    code: { type: String, required: true },
    description: { type: String, required: true },
    units: { type: Number, required: true, min: 1, default: 1 },
    fee: { type: String, required: true },
  },
  { _id: false }
);

const billingInfoSchema = new Schema<BillingInfo>(
  {
    cptCodes: { type: [cptCodeSchema], default: [] },
    billingStatus: {
      type: String,
      enum: ['unbilled', 'billed', 'paid', 'denied'],
      default: 'unbilled',
      index: true,
    },
    insuranceClaimId: { type: String },
    totalFee: { type: String, required: true, default: '0.00' },
    billedAt: { type: Date },
    paidAt: { type: Date },
  },
  { _id: false }
);

const attachmentSchema = new Schema<Attachment>(
  {
    fileId: { type: String, required: true },
    fileName: { type: String, required: true },
    fileType: { type: String, enum: ['PDF', 'JPEG', 'PNG', 'DICOM'], required: true },
    fileSize: { type: Number, required: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    uploadedAt: { type: Date, default: Date.now },
    storageKey: { type: String, required: true },
  },
  { _id: true }
);
const encounterSchema = new Schema<Encounter>(
  {
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    attendingDoctorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    encounteredBy: { type: Schema.Types.ObjectId, ref: 'User' },
    type: {
      type: String,
      enum: ['consultation', 'telemedicine', 'follow-up', 'procedure'],
      default: 'consultation',
    },
    appointmentId: { type: Schema.Types.ObjectId, ref: 'Appointment' },
    templateVersionId: { type: Schema.Types.ObjectId, ref: 'EncounterTemplate' },
    chiefComplaint: { type: String, required: true },
    status: {
      type: String,
      enum: ENCOUNTER_STATUSES,
      default: 'open',
      index: true,
    },
    notes: { type: String },
    soapNotes: { type: soapNotesSchema },
    treatmentPlan: { type: String },
    diagnosis: { type: [diagnosisSchema], default: undefined },
    vitalSigns: { type: vitalSignsSchema },
    prescriptions: { type: [prescriptionSchema], default: undefined },
    followUpDate: { type: Date },
    aiSummary: { type: String },
    patientFriendlySummary: { type: String },
    dischargeSummary: { type: String },
    dischargeSummaryGeneratedAt: { type: Date },
    dischargeNotificationSentAt: { type: Date },
    completionIdempotencyKey: { type: String },
    patientNotes: {
      type: [
        new Schema(
          { note: { type: String, required: true }, createdAt: { type: Date, default: Date.now } },
          { _id: true }
        ),
      ],
      default: [],
    },
    billing: { type: billingInfoSchema },
    attachments: { type: [attachmentSchema], default: [] },
    // Outcome tracking fields
    outcome: {
      type: String,
      enum: ['resolved', 'improved', 'unchanged', 'deteriorated', 'referred', 'deceased'],
    },
    outcomeNotes: { type: String, maxlength: 2000 },
    followUpRequired: { type: Boolean, default: false },
    followUpCompleted: { type: Boolean, default: false },
    followUpReminderSentAt: { type: Date },
    followUpEncounterId: { type: Schema.Types.ObjectId, ref: 'Encounter' },
    patientAdherence: { type: String, enum: ['full', 'partial', 'none', 'unknown'] },
  },
  { timestamps: true, versionKey: false }
);

encounterSchema.add(baseSchema);

// Compound index for paginated clinic-scoped queries
encounterSchema.index({ clinicId: 1, patientId: 1, createdAt: -1 });
encounterSchema.index({ clinicId: 1, createdAt: -1 }); // List encounters for clinic
encounterSchema.index({ patientId: 1, createdAt: -1 }); // Patient encounter history
encounterSchema.index({ clinicId: 1, patientId: 1, status: 1 }); // Filter by status
encounterSchema.index({ encounteredBy: 1, createdAt: -1 }); // Doctor's encounters
// Compound index for search/filter performance (issue #394)
encounterSchema.index({ clinicId: 1, createdAt: -1, status: 1 });
encounterSchema.index({ clinicId: 1, status: 1, createdAt: -1 }); // Status-first filter + date sort
encounterSchema.index({ clinicId: 1, attendingDoctorId: 1, createdAt: -1 }); // Doctor-scoped queries
// Targeted text index on searchable fields (replaces wildcard $** index)
encounterSchema.index({ chiefComplaint: 'text', notes: 'text' }, { name: 'encounter_text_search' });
// Compound index for follow-up queue queries
encounterSchema.index({ clinicId: 1, followUpRequired: 1, followUpDate: 1, followUpCompleted: 1 });

const FREE_TEXT_FIELDS = ['chiefComplaint', 'notes', 'treatmentPlan', 'aiSummary'] as const;
const SOAP_FIELDS = ['subjective', 'objective', 'assessment', 'plan'] as const;

encounterSchema.pre('save', function () {
  // Cast to a record type so dynamic field access type-checks without `as any`.
  const doc = this as unknown as Record<string, unknown>;
  for (const field of FREE_TEXT_FIELDS) {
    const val = doc[field];
    if (val) doc[field] = sanitizeText(val);
  }
  // Sanitize SOAP rich-text HTML fields (strip dangerous tags/attrs)
  if (this.soapNotes) {
    const soapNotes = this.soapNotes as unknown as Record<string, string | undefined>;
    for (const field of SOAP_FIELDS) {
      const val = soapNotes[field];
      if (val) soapNotes[field] = sanitizeHtml(val);
    }
  }
});

encounterSchema.pre('findOneAndUpdate', function () {
  const update = this.getUpdate() as unknown as Record<string, unknown> & {
    $set?: Record<string, unknown>;
  };
  if (!update) return;

  for (const field of FREE_TEXT_FIELDS) {
    if (update[field]) update[field] = sanitizeText(update[field]);
    if (update.$set?.[field]) update.$set[field] = sanitizeText(update.$set[field]);
  }

  if (update.soapNotes) {
    for (const field of SOAP_FIELDS) {
      const val = update.soapNotes[field];
      if (val) update.soapNotes[field] = sanitizeHtml(val);
    }
  }
  if (update.$set?.soapNotes) {
    for (const field of SOAP_FIELDS) {
      const val = update.$set.soapNotes[field];
      if (val) update.$set.soapNotes[field] = sanitizeHtml(val);
    }
  }
});

export const EncounterModel = (models.Encounter ||
  model<Encounter>('Encounter', encounterSchema)) as import('mongoose').Model<Encounter>;

/**
 * Re-sanitise all stored SOAP rich-text fields with the current `sanitizeHtml`
 * implementation. Idempotent: fields whose sanitised value is unchanged are
 * not written, so re-running the migration is a no-op.
 *
 * Returns the number of encounters that were actually updated.
 */
export async function resanitizeEncounterSoapNotes(): Promise<{
  scanned: number;
  updated: number;
}> {
  let scanned = 0;
  let updated = 0;

  const cursor = EncounterModel.find({
    $or: SOAP_FIELDS.map((field) => ({ [`soapNotes.${field}`]: { $exists: true, $ne: null } })),
  })
    .select({ soapNotes: 1 })
    .cursor();

  for await (const doc of cursor) {
    scanned += 1;
    const soap = doc.soapNotes as SoapNotes | undefined;
    if (!soap) continue;

    const cleaned: SoapNotes = {};
    let changed = false;

    for (const field of SOAP_FIELDS) {
      const val = soap[field];
      if (typeof val !== 'string' || val.length === 0) continue;
      const sanitized = sanitizeHtml(val);
      cleaned[field] = sanitized;
      if (sanitized !== val) changed = true;
    }

    if (!changed) continue;

    await EncounterModel.updateOne({ _id: doc._id }, { $set: { soapNotes: cleaned } });
    updated += 1;
  }

  logger.info({ scanned, updated }, 'Re-sanitised encounter SOAP notes');
  return { scanned, updated };
}
