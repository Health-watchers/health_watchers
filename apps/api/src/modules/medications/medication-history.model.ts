import mongoose, { Document, Schema } from 'mongoose';

export interface IRefillRecord {
  refillDate: Date;
  dispensedQuantity: number;
  pharmacyNotes?: string;
}

export type MedicationRecordSource = 'clinic' | 'patient_reported' | 'reconciled';

export interface IMedicationHistory extends Document {
  patientId: mongoose.Types.ObjectId;
  clinicId?: mongoose.Types.ObjectId;
  encounterId: mongoose.Types.ObjectId;
  prescribingDoctorId: mongoose.Types.ObjectId;
  medicationName: string;
  normalizedName?: string;
  rxCui?: string;
  dosage: string;
  frequency: string;
  startDate: Date;
  endDate?: Date;
  active: boolean;
  source?: MedicationRecordSource;
  sourceUpdatedAt?: Date;
  reconciledAt?: Date;
  reconciledBy?: mongoose.Types.ObjectId;
  version: number;
  refillHistory: IRefillRecord[];
  interactionWarnings: string[];
  createdAt?: Date;
  updatedAt?: Date;
}

export function normalizeDrugName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

const RefillRecordSchema = new Schema<IRefillRecord>(
  {
    refillDate: { type: Date, required: true },
    dispensedQuantity: { type: Number, required: true },
    pharmacyNotes: { type: String },
  },
  { _id: false }
);

const MedicationHistorySchema = new Schema<IMedicationHistory>(
  {
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', index: true },
    encounterId: { type: Schema.Types.ObjectId, ref: 'Encounter', required: true },
    prescribingDoctorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    medicationName: { type: String, required: true, trim: true },
    normalizedName: { type: String, index: true },
    rxCui: { type: String, trim: true },
    dosage: { type: String, required: true, trim: true },
    frequency: { type: String, required: true, trim: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date },
    active: { type: Boolean, default: true, index: true },
    source: {
      type: String,
      enum: ['clinic', 'patient_reported', 'reconciled'],
      default: 'clinic',
    },
    sourceUpdatedAt: { type: Date },
    reconciledAt: { type: Date },
    reconciledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    version: { type: Number, default: 0, min: 0 },
    refillHistory: [RefillRecordSchema],
    interactionWarnings: [{ type: String }],
  },
  { timestamps: true }
);

MedicationHistorySchema.pre('validate', function (next) {
  if (typeof this.medicationName === 'string' && this.medicationName.trim().length > 0) {
    this.normalizedName = normalizeDrugName(this.medicationName);
  }
  if (typeof this.rxCui === 'string') {
    const trimmed = this.rxCui.trim();
    this.rxCui = trimmed.length > 0 ? trimmed : undefined;
  }
  next();
});

MedicationHistorySchema.index({ patientId: 1, active: 1, startDate: -1 });
MedicationHistorySchema.index(
  { patientId: 1, clinicId: 1, createdAt: -1 },
  { name: 'medications_patientId_clinicId_createdAt' }
);
// Prevent concurrent inserts of duplicate active medications for the same patient.
MedicationHistorySchema.index(
  { patientId: 1, normalizedName: 1 },
  {
    unique: true,
    partialFilterExpression: { active: true, normalizedName: { $type: 'string' } },
    name: 'uniq_active_patient_medication',
  }
);

export const MedicationHistoryModel = (mongoose.models.MedicationHistory ||
  mongoose.model<IMedicationHistory>(
    'MedicationHistory',
    MedicationHistorySchema
  )) as mongoose.Model<IMedicationHistory>;
