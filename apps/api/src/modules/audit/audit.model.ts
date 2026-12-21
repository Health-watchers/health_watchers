import { Schema, Types, model, models } from 'mongoose';
import { auditHashChainPlugin } from './audit-chain.plugin';

export type AuditAction =
  | 'LOGIN_SUCCESS'
  | 'LOGIN_FAILURE'
  | 'PATIENT_VIEW'
  | 'PATIENT_CREATE'
  | 'PATIENT_UPDATE'
  | 'PATIENT_DELETE'
  | 'ENCOUNTER_VIEW'
  | 'ENCOUNTER_CREATE'
  | 'ENCOUNTER_UPDATE'
  | 'PAYMENT_CREATE'
  | 'EXPORT_PATIENT_DATA'
  | 'EXPORT_BULK_PATIENT_DATA'
  | 'EXPORT_RESEARCH_DATA'
  | 'EXPORT_SCHEDULE_CREATED'
  | 'EXPORT_SCHEDULE_UPDATED'
  | 'EXPORT_SCHEDULE_DELETED'
  | 'EXPORT_SCHEDULE_RUN'
  | 'ALLERGY_CREATE'
  | 'ALLERGY_UPDATE'
  | 'ALLERGY_DELETE'
  | 'ALLERGY_OVERRIDE'
  | 'KEYPAIR_CREATE'
  | 'KEYPAIR_ROTATE'
  | 'DISPUTE_OPENED'
  | 'DISPUTE_RESOLVED'
  | 'REFUND_ISSUED'
  | 'IMMUNIZATION_CREATE'
  | 'IMMUNIZATION_UPDATE'
  | 'IMMUNIZATION_DELETE'
  | 'IMMUNIZATION_CERTIFICATE'
  | 'IMMUNIZATION_ANALYTICS'
  | 'IMMUNIZATION_LOT_RECALL'
  | 'IMMUNIZATION_RECALL'
  | 'PATIENT_PHOTO_UPLOAD'
  | 'PATIENT_PHOTO_ACCESS'
  | 'PATIENT_PHOTO_DELETE'
  | 'PAYMENT_EXPORT'
  | 'DOSAGE_CALCULATION'
  | 'CRITICAL_LAB_RESULT'
  | 'CRITICAL_LAB_ACKNOWLEDGED'
  | 'CLINIC_SWITCH'
  | 'DATA_EXPORT_REQUEST'
  | 'DATA_EXPORT_FULFILLED'
  | 'CONSENT_VERSION_ACCEPTED'
  | 'MUTATION_CREATE'
  | 'MUTATION_UPDATE'
  | 'MUTATION_DELETE'
  | 'API_KEY_CREATE'
  | 'API_KEY_ROTATE'
  | 'API_KEY_REVOKE'
  | 'API_KEY_UPDATE'
  | 'API_KEY_GRACE_USE'
  | 'API_KEY_GRACE_EXPIRED'
  | 'COMMUNICATION_LOG_CREATED'
  | 'COMMUNICATION_LOG_VIEWED'
  | 'ACCOUNT_LOCKED'
  | 'ACCOUNT_UNLOCKED'
  | 'PORTAL_LOGIN_FAILED'
  | 'PORTAL_ACCOUNT_LOCKED'
  | 'PORTAL_ACCOUNT_UNLOCKED'
  | 'PORTAL_CAPTCHA_REQUIRED'
  | 'INTERACTION_DATA_REFRESH'
  | 'NOTIFICATION_DISPATCH'
  | 'NOTIFICATION_TEMPLATE_UPDATE'
  | 'TELEHEALTH_SESSION_CREATE'
  | 'TELEHEALTH_SESSION_JOIN'
  | 'TELEHEALTH_SESSION_END'
  | 'TELEHEALTH_RECORDING_CONSENT'
  | 'TELEHEALTH_RECORDING_START'
  | 'TELEHEALTH_RECORDING_STOP'
  | 'TELEHEALTH_SESSION_ARCHIVE'
  | 'FHIR_ACCESS'
  | 'EMERGENCY_ACCESS_GRANTED'
  | 'EMERGENCY_ACCESS_ENDED'
  | 'EMERGENCY_ACCESS_REVIEWED'
  | 'NEW_DEVICE_LOGIN'
  | 'UNRECOGNIZED_LOGIN_REPORTED'
  | 'CLAIM_FORM_EXPORT'
  | 'SECURITY_SSRF_BLOCKED'
  | 'AUDIT_LEGAL_HOLD_SET'
  | 'AUDIT_LEGAL_HOLD_RELEASED'
  | 'AUDIT_RETENTION_POLICY_UPDATED'
  | 'AUDIT_ARCHIVE_CREATED'
  | 'AUDIT_ARCHIVE_VERIFIED';

export interface AuditLog {
  userId?: Types.ObjectId;
  clinicId?: Types.ObjectId;
  action: AuditAction;
  resourceType?: string;
  resourceId?: string;
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
  outcome: 'SUCCESS' | 'FAILURE';
  metadata?: Record<string, unknown>;
  /** Set when the access happened under a break-the-glass grant (#1493) */
  emergencyAccess?: boolean;
  /** Record-level litigation hold flag — skips archival deletion when true (#1858) */
  legalHold?: boolean;
  timestamp: Date;
  // Hash chain (#1494) — set by auditHashChainPlugin on insert
  chainId?: string;
  chainSeq?: number;
  prevHash?: string;
  hash?: string;
}

const auditLogSchema = new Schema<AuditLog>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: false },
    clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: false },
    action: {
      type: String,
      required: true,
      enum: [
        'LOGIN_SUCCESS',
        'LOGIN_FAILURE',
        'PATIENT_VIEW',
        'PATIENT_CREATE',
        'PATIENT_UPDATE',
        'PATIENT_DELETE',
        'ENCOUNTER_VIEW',
        'ENCOUNTER_CREATE',
        'ENCOUNTER_UPDATE',
        'PAYMENT_CREATE',
        'EXPORT_PATIENT_DATA',
        'EXPORT_BULK_PATIENT_DATA',
        'EXPORT_RESEARCH_DATA',
        'EXPORT_SCHEDULE_CREATED',
        'EXPORT_SCHEDULE_UPDATED',
        'EXPORT_SCHEDULE_DELETED',
        'EXPORT_SCHEDULE_RUN',
        'ALLERGY_CREATE',
        'ALLERGY_UPDATE',
        'ALLERGY_DELETE',
        'ALLERGY_OVERRIDE',
        'KEYPAIR_CREATE',
        'KEYPAIR_ROTATE',
        'DISPUTE_OPENED',
        'DISPUTE_RESOLVED',
        'REFUND_ISSUED',
        'IMMUNIZATION_CREATE',
        'IMMUNIZATION_UPDATE',
        'IMMUNIZATION_DELETE',
        'IMMUNIZATION_CERTIFICATE',
        'IMMUNIZATION_ANALYTICS',
        'IMMUNIZATION_LOT_RECALL',
        'IMMUNIZATION_RECALL',
        'PATIENT_PHOTO_UPLOAD',
        'PATIENT_PHOTO_ACCESS',
        'PATIENT_PHOTO_DELETE',
        'PAYMENT_EXPORT',
        'DOSAGE_CALCULATION',
        'CRITICAL_LAB_RESULT',
        'CRITICAL_LAB_ACKNOWLEDGED',
        'CLINIC_SWITCH',
        'DATA_EXPORT_REQUEST',
        'DATA_EXPORT_FULFILLED',
        'CONSENT_VERSION_ACCEPTED',
        'MUTATION_CREATE',
        'MUTATION_UPDATE',
        'MUTATION_DELETE',
        'API_KEY_CREATE',
        'API_KEY_ROTATE',
        'API_KEY_REVOKE',
        'API_KEY_UPDATE',
        'API_KEY_GRACE_USE',
        'API_KEY_GRACE_EXPIRED',
        'COMMUNICATION_LOG_CREATED',
        'COMMUNICATION_LOG_VIEWED',
        'ACCOUNT_LOCKED',
        'ACCOUNT_UNLOCKED',
        'PORTAL_LOGIN_FAILED',
        'PORTAL_ACCOUNT_LOCKED',
        'PORTAL_ACCOUNT_UNLOCKED',
        'PORTAL_CAPTCHA_REQUIRED',
        'INTERACTION_DATA_REFRESH',
        'NOTIFICATION_DISPATCH',
        'NOTIFICATION_TEMPLATE_UPDATE',
        'TELEHEALTH_SESSION_CREATE',
        'TELEHEALTH_SESSION_JOIN',
        'TELEHEALTH_SESSION_END',
        'TELEHEALTH_RECORDING_CONSENT',
        'TELEHEALTH_RECORDING_START',
        'TELEHEALTH_RECORDING_STOP',
        'TELEHEALTH_SESSION_ARCHIVE',
        'FHIR_ACCESS',
        'EMERGENCY_ACCESS_GRANTED',
        'EMERGENCY_ACCESS_ENDED',
        'EMERGENCY_ACCESS_REVIEWED',
        'NEW_DEVICE_LOGIN',
        'UNRECOGNIZED_LOGIN_REPORTED',
        'CLAIM_FORM_EXPORT',
        'SECURITY_SSRF_BLOCKED',
        'AUDIT_LEGAL_HOLD_SET',
        'AUDIT_LEGAL_HOLD_RELEASED',
        'AUDIT_RETENTION_POLICY_UPDATED',
        'AUDIT_ARCHIVE_CREATED',
        'AUDIT_ARCHIVE_VERIFIED',
      ],
      index: true,
    },
    resourceType: { type: String, required: false },
    resourceId: { type: String, required: false, index: true },
    ipAddress: { type: String, required: false },
    userAgent: { type: String, required: false },
    requestId: { type: String, required: false, index: true },
    outcome: { type: String, enum: ['SUCCESS', 'FAILURE'], required: true, default: 'SUCCESS' },
    metadata: { type: Schema.Types.Mixed, required: false },
    emergencyAccess: { type: Boolean, required: false },
    legalHold: { type: Boolean, required: false, default: false },
    timestamp: { type: Date, required: true, default: () => new Date(), index: true },
  },
  {
    timestamps: false,
    versionKey: false,
    collection: 'audit_logs',
  }
);

// Tamper evidence: per-clinic SHA-256 hash chain (#1494)
auditLogSchema.plugin(auditHashChainPlugin);

// Prevent updates and deletes - immutable logs
auditLogSchema.pre('updateOne', function () {
  throw new Error('Audit logs are immutable and cannot be updated');
});

auditLogSchema.pre('updateMany', function () {
  throw new Error('Audit logs are immutable and cannot be updated');
});

auditLogSchema.pre('findOneAndUpdate', function () {
  throw new Error('Audit logs are immutable and cannot be updated');
});

auditLogSchema.pre('deleteOne', function () {
  throw new Error('Audit logs are immutable and cannot be deleted');
});

auditLogSchema.pre('deleteMany', function () {
  throw new Error('Audit logs are immutable and cannot be deleted');
});

auditLogSchema.pre('findOneAndDelete', function () {
  throw new Error('Audit logs are immutable and cannot be deleted');
});

// Indexes for efficient querying
auditLogSchema.index({ timestamp: -1 });
auditLogSchema.index({ userId: 1, timestamp: -1 });
auditLogSchema.index({ clinicId: 1, timestamp: -1 });
auditLogSchema.index({ action: 1, timestamp: -1 });
auditLogSchema.index({ outcome: 1, timestamp: -1 });
auditLogSchema.index({ resourceType: 1, timestamp: -1 });
auditLogSchema.index({ ipAddress: 1, timestamp: -1 });
auditLogSchema.index(
  { emergencyAccess: 1, timestamp: -1 },
  { partialFilterExpression: { emergencyAccess: true } }
);
auditLogSchema.index(
  { legalHold: 1, timestamp: 1 },
  { partialFilterExpression: { legalHold: true } }
);
// Full-text search across action field (metadata is Mixed so not indexable as text)
auditLogSchema.index({ action: 'text' }, { name: 'audit_text_search' });
// Retention policy (#1858): Do NOT add a MongoDB TTL index on `timestamp`.
// Automatic TTL deletion cannot respect litigation holds or per-jurisdiction retention
// periods and does not archive records before deletion. Expiring audit logs are exported
// to immutable WORM storage (S3 Object Lock), verified, and then deleted by the scheduled
// `audit-log-archival` job (`audit-archival.service.ts`), with 6 years (2,190 days) as the
// mandatory HIPAA minimum floor.

export const AuditLogModel = models.AuditLog || model<AuditLog>('AuditLog', auditLogSchema);
