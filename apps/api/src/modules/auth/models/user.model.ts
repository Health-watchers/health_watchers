import bcrypt from 'bcryptjs';
import { Schema, Types, model, models } from 'mongoose';
import { AppRole } from '@api/types/express';
import { baseSchema } from '@api/shared';

const ROLES: AppRole[] = [
  'SUPER_ADMIN',
  'CLINIC_ADMIN',
  'DOCTOR',
  'NURSE',
  'ASSISTANT',
  'READ_ONLY',
  'PATIENT',
];

export interface UserPreferences {
  language: string;
  theme: 'light' | 'dark' | 'system';
  defaultView: 'dashboard' | 'patients' | 'appointments' | 'encounters';
  emailNotifications: boolean;
  inAppNotifications: boolean;
  notificationTypes: {
    referral_received: boolean;
    payment_confirmed: boolean;
    appointment_reminder: boolean;
    ai_summary_ready: boolean;
    lab_result_ready: boolean;
    high_risk_patient: boolean;
    system: boolean;
    balance_low_warning: boolean;
    balance_critical: boolean;
    large_transaction: boolean;
    unrecognized_transaction: boolean;
    follow_up_reminder: boolean;
  };
}

export interface User {
  fullName: string;
  email: string;
  password: string;
  role: AppRole;
  roleVersion?: number;
  roleChangedAt?: Date;
  clinicId: Types.ObjectId;
  patientId?: Types.ObjectId; // set when role === 'PATIENT'
  isActive: boolean;
  createdBy?: Types.ObjectId;
  emailVerified: boolean;
  emailVerificationTokenHash?: string;
  invitationTokenHash?: string;
  invitationTokenExpiresAt?: Date;
  mfaEnabled: boolean;
  mfaSecret?: string;
  mfaBackupCodes?: string[]; // hashed backup codes
  passkeyCount: number; // registered WebAuthn passkeys (see passkey.model.ts)
  resetPasswordTokenHash?: string;
  resetPasswordExpiresAt?: Date;
  failedLoginAttempts: number;
  failedMfaAttempts: number;
  lockedUntil?: Date; // brute-force protection
  mustChangePassword?: boolean; // Force password change on next login
  mfaGracePeriodEndsAt?: Date; // DOCTOR/NURSE: deadline to enable MFA before login is blocked
  preferences: UserPreferences;
  avatarUrl?: string;
  avatarStorageKey?: string;
  timezone?: string; // IANA timezone for the user, e.g. 'Africa/Lagos'
  stellarPublicKey?: string; // Doctor's personal Stellar wallet for payment splits
  // Portal MFA fields (for PATIENT role)
  portalMfaEnabled?: boolean;
  portalMfaSecret?: string;
  portalMfaBackupCodes?: string[]; // hashed backup codes
  portalMfaMethod?: 'totp' | 'sms'; // MFA method preference
  portalPhoneNumber?: string; // For SMS OTP
  portalMfaEnabledAt?: Date;
  // Portal login brute-force protection (Issue #1666)
  portalFailedLoginAttempts?: number;
  portalLockedUntil?: Date;
  portalLastFailedLoginAt?: Date;
  portalCaptchaRequired?: boolean;
  portalUnlockTokenHash?: string;
  portalUnlockTokenExpiresAt?: Date;
  portalUnlockChannel?: 'email' | 'sms';
  createdAt?: Date;
  updatedAt?: Date;
}

const userSchema = new Schema(
  {
    fullName: { type: String, required: true, trim: true },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: { type: String, required: true },
    role: { type: String, enum: ROLES, required: true },
    roleVersion: { type: Number, default: 0, min: 0 },
    roleChangedAt: { type: Date, required: false, default: undefined },
    patientId: { type: Schema.Types.ObjectId, ref: 'Patient', default: undefined },
    emailVerified: { type: Boolean, default: false },
    emailVerificationTokenHash: {
      type: String,
      required: false,
      select: false,
      default: undefined,
    },
    invitationTokenHash: {
      type: String,
      required: false,
      select: false,
      default: undefined,
    },
    invitationTokenExpiresAt: {
      type: Date,
      required: false,
      select: false,
      default: undefined,
    },
    mfaEnabled: { type: Boolean, default: false },
    mfaSecret: {
      type: String,
      required: false,
      select: false,
      default: undefined,
    },
    mfaBackupCodes: {
      type: [String],
      required: false,
      select: false,
      default: undefined,
    },
    passkeyCount: { type: Number, default: 0, min: 0 },
    resetPasswordTokenHash: {
      type: String,
      required: false,
      select: false,
      default: undefined,
    },
    resetPasswordExpiresAt: {
      type: Date,
      required: false,
      select: false,
      default: undefined,
      index: true,
    },
    failedLoginAttempts: { type: Number, required: false, default: 0 },
    failedMfaAttempts: { type: Number, required: false, default: 0 },
    lockedUntil: {
      type: Date,
      required: false,
      default: undefined,
      index: true,
    },
    mustChangePassword: { type: Boolean, default: false },
    mfaGracePeriodEndsAt: {
      type: Date,
      required: false,
      default: undefined,
      index: true,
    },
    preferences: {
      language: { type: String, default: 'en' },
      theme: { type: String, enum: ['light', 'dark', 'system'], default: 'system' },
      defaultView: {
        type: String,
        enum: ['dashboard', 'patients', 'appointments', 'encounters'],
        default: 'dashboard',
      },
      emailNotifications: { type: Boolean, default: true },
      inAppNotifications: { type: Boolean, default: true },
      notificationTypes: {
        referral_received: { type: Boolean, default: true },
        payment_confirmed: { type: Boolean, default: true },
        appointment_reminder: { type: Boolean, default: true },
        ai_summary_ready: { type: Boolean, default: true },
        lab_result_ready: { type: Boolean, default: true },
        high_risk_patient: { type: Boolean, default: true },
        system: { type: Boolean, default: true },
        balance_low_warning: { type: Boolean, default: true },
        balance_critical: { type: Boolean, default: true },
        large_transaction: { type: Boolean, default: true },
        unrecognized_transaction: { type: Boolean, default: true },
        follow_up_reminder: { type: Boolean, default: true },
      },
    },
    stellarPublicKey: { type: String, sparse: true, index: true },
    avatarUrl: { type: String, default: undefined },
    avatarStorageKey: { type: String, default: undefined, select: false },
    timezone: { type: String, default: undefined },
    portalMfaEnabled: { type: Boolean, default: false },
    portalMfaSecret: {
      type: String,
      required: false,
      select: false,
      default: undefined,
    },
    portalMfaBackupCodes: {
      type: [String],
      required: false,
      select: false,
      default: undefined,
    },
    portalMfaMethod: {
      type: String,
      enum: ['totp', 'sms'],
      required: false,
      default: undefined,
    },
    portalPhoneNumber: {
      type: String,
      required: false,
      default: undefined,
    },
    portalMfaEnabledAt: {
      type: Date,
      required: false,
      default: undefined,
    },
    // Portal login brute-force protection (Issue #1666)
    portalFailedLoginAttempts: { type: Number, required: false, default: 0 },
    portalLockedUntil: {
      type: Date,
      required: false,
      default: undefined,
      index: true,
    },
    portalLastFailedLoginAt: {
      type: Date,
      required: false,
      default: undefined,
    },
    portalCaptchaRequired: { type: Boolean, required: false, default: false },
    portalUnlockTokenHash: {
      type: String,
      required: false,
      select: false,
      default: undefined,
    },
    portalUnlockTokenExpiresAt: {
      type: Date,
      required: false,
      select: false,
      default: undefined,
    },
    portalUnlockChannel: {
      type: String,
      enum: ['email', 'sms'],
      required: false,
      default: undefined,
    },
  },
  { timestamps: true, versionKey: false }
);

userSchema.add(baseSchema);

userSchema.pre('save', async function () {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 12);
});

userSchema.index({ clinicId: 1, role: 1 }); // List users by clinic and role
userSchema.index({ clinicId: 1, isActive: 1 }); // Active users per clinic

export const UserModel = (models.User ||
  model<User>('User', userSchema)) as import('mongoose').Model<User>;
