import { Schema, Types, model, models } from 'mongoose';

/**
 * Mandatory HIPAA minimum retention period: 6 years (45 CFR § 164.530(j)).
 * No clinic or jurisdiction policy may configure retention below this floor.
 */
export const MIN_RETENTION_DAYS = 6 * 365; // 2,190 days

export type RetentionJurisdiction =
  | 'US_FEDERAL'
  | 'US_CA'
  | 'US_NY'
  | 'US_MA'
  | 'US_TX'
  | 'EU_GDPR'
  | 'UK_NHS'
  | 'CUSTOM';

/**
 * Minimum retention periods (in days) enforced per jurisdiction.
 * All values are >= MIN_RETENTION_DAYS (6 years).
 */
export const JURISDICTION_MIN_RETENTION_DAYS: Record<RetentionJurisdiction, number> = {
  US_FEDERAL: 6 * 365, // 6 years (HIPAA floor)
  US_CA: 7 * 365, // 7 years (California medical records / audit standard)
  US_NY: 6 * 365, // 6 years (NY 10 NYCRR § 405.10)
  US_MA: 7 * 365, // 7 years (Massachusetts M.G.L. c. 111 § 70)
  US_TX: 7 * 365, // 7 years (Texas 22 TAC § 165.1)
  EU_GDPR: 6 * 365, // 6 years minimum (harmonized with HIPAA for cross-border clinics)
  UK_NHS: 8 * 365, // 8 years (NHS Records Management Code of Practice)
  CUSTOM: 6 * 365, // 6 years floor; clinic may set any higher value
};

export type ObjectLockMode = 'COMPLIANCE' | 'GOVERNANCE';

export interface AuditRetentionPolicy {
  clinicId: Types.ObjectId;
  jurisdiction: RetentionJurisdiction;
  retentionDays: number;
  objectLockMode: ObjectLockMode;
  archiveRetentionDays: number;
  updatedBy?: Types.ObjectId | undefined;
  createdAt?: Date | undefined;
  updatedAt?: Date | undefined;
}

const auditRetentionPolicySchema = new Schema<AuditRetentionPolicy>(
  {
    clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, unique: true },
    jurisdiction: {
      type: String,
      enum: ['US_FEDERAL', 'US_CA', 'US_NY', 'US_MA', 'US_TX', 'EU_GDPR', 'UK_NHS', 'CUSTOM'],
      required: true,
      default: 'US_FEDERAL',
    },
    retentionDays: {
      type: Number,
      required: true,
      min: MIN_RETENTION_DAYS,
      default: MIN_RETENTION_DAYS,
    },
    objectLockMode: {
      type: String,
      enum: ['COMPLIANCE', 'GOVERNANCE'],
      required: true,
      default: 'COMPLIANCE',
    },
    archiveRetentionDays: {
      type: Number,
      required: true,
      min: MIN_RETENTION_DAYS,
      default: 7 * 365,
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: false },
  },
  {
    timestamps: true,
    versionKey: false,
    collection: 'audit_retention_policies',
  }
);

export const AuditRetentionPolicyModel =
  models.AuditRetentionPolicy ||
  model<AuditRetentionPolicy>('AuditRetentionPolicy', auditRetentionPolicySchema);

// ── Legal Holds ───────────────────────────────────────────────────────────────

export type LegalHoldScope = 'CLINIC' | 'PATIENT';

export interface AuditLegalHold {
  scope: LegalHoldScope;
  clinicId: Types.ObjectId;
  /** Required when scope === 'PATIENT'. Matches audit log `resourceId` or `metadata.patientId`. */
  patientId?: string | undefined;
  active: boolean;
  reason: string;
  caseReference?: string | undefined;
  placedBy: Types.ObjectId;
  placedAt: Date;
  releasedBy?: Types.ObjectId | undefined;
  releasedAt?: Date | undefined;
  releaseReason?: string | undefined;
}

const auditLegalHoldSchema = new Schema<AuditLegalHold>(
  {
    scope: { type: String, enum: ['CLINIC', 'PATIENT'], required: true },
    clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    patientId: { type: String, required: false },
    active: { type: Boolean, required: true, default: true, index: true },
    reason: { type: String, required: true, trim: true, maxlength: 1000 },
    caseReference: { type: String, required: false, trim: true, maxlength: 200 },
    placedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    placedAt: { type: Date, required: true, default: () => new Date() },
    releasedBy: { type: Schema.Types.ObjectId, ref: 'User', required: false },
    releasedAt: { type: Date, required: false },
    releaseReason: { type: String, required: false, trim: true, maxlength: 1000 },
  },
  {
    timestamps: false,
    versionKey: false,
    collection: 'audit_legal_holds',
  }
);

auditLegalHoldSchema.index({ clinicId: 1, active: 1, scope: 1 });
auditLegalHoldSchema.index(
  { clinicId: 1, patientId: 1, active: 1 },
  { partialFilterExpression: { scope: 'PATIENT', active: true } }
);

export const AuditLegalHoldModel =
  models.AuditLegalHold || model<AuditLegalHold>('AuditLegalHold', auditLegalHoldSchema);

// ── Archive Manifests ─────────────────────────────────────────────────────────

export interface AuditArchiveManifest {
  archiveId: string;
  /** Clinic ObjectId string, or `'global'` for unscoped audit records */
  clinicId: string;
  bucket: string;
  objectKey: string;
  recordCount: number;
  fromTimestamp: Date;
  toTimestamp: Date;
  sha256Checksum: string;
  objectLockMode: ObjectLockMode;
  retainUntilDate: Date;
  verified: boolean;
  verifiedAt?: Date | undefined;
  deletedFromPrimary: boolean;
  deletedAt?: Date | undefined;
  createdAt: Date;
}

const auditArchiveManifestSchema = new Schema<AuditArchiveManifest>(
  {
    archiveId: { type: String, required: true, unique: true },
    clinicId: { type: String, required: true, index: true },
    bucket: { type: String, required: true },
    objectKey: { type: String, required: true },
    recordCount: { type: Number, required: true, min: 1 },
    fromTimestamp: { type: Date, required: true },
    toTimestamp: { type: Date, required: true },
    sha256Checksum: { type: String, required: true },
    objectLockMode: { type: String, enum: ['COMPLIANCE', 'GOVERNANCE'], required: true },
    retainUntilDate: { type: Date, required: true },
    verified: { type: Boolean, required: true, default: false },
    verifiedAt: { type: Date, required: false },
    deletedFromPrimary: { type: Boolean, required: true, default: false },
    deletedAt: { type: Date, required: false },
    createdAt: { type: Date, required: true, default: () => new Date() },
  },
  {
    timestamps: false,
    versionKey: false,
    collection: 'audit_archives',
  }
);

auditArchiveManifestSchema.index({ clinicId: 1, createdAt: -1 });

export const AuditArchiveManifestModel =
  models.AuditArchiveManifest ||
  model<AuditArchiveManifest>('AuditArchiveManifest', auditArchiveManifestSchema);
