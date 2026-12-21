import { Schema, Types, model, models } from 'mongoose';
import { AppRole } from '@api/types/express';

const INVITATION_ROLES: AppRole[] = [
  'SUPER_ADMIN',
  'CLINIC_ADMIN',
  'DOCTOR',
  'NURSE',
  'ASSISTANT',
  'READ_ONLY',
  'PATIENT',
  'ADMIN',
];

export type InvitationTokenStatus = 'pending' | 'accepted' | 'revoked' | 'superseded';

export type InvitationRevocationReason =
  | 'superseded'
  | 'role_changed'
  | 'user_deactivated'
  | 'manual_revocation'
  | 'clinic_changed';

export interface InvitationToken {
  userId: Types.ObjectId;
  clinicId: Types.ObjectId;
  email: string;
  role: AppRole;
  roleVersion: number;
  tokenHash: string;
  status: InvitationTokenStatus;
  invitedBy?: Types.ObjectId;
  expiresAt: Date;
  acceptedAt?: Date;
  revokedAt?: Date;
  revokedReason?: InvitationRevocationReason;
  supersededBy?: Types.ObjectId;
  createdAt?: Date;
  updatedAt?: Date;
}

const invitationTokenSchema = new Schema<InvitationToken>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    role: { type: String, enum: INVITATION_ROLES, required: true },
    roleVersion: { type: Number, required: true, default: 0, min: 0 },
    tokenHash: { type: String, required: true, unique: true, index: true },
    status: {
      type: String,
      enum: ['pending', 'accepted', 'revoked', 'superseded'],
      default: 'pending',
      index: true,
    },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', default: undefined },
    expiresAt: { type: Date, required: true, index: true },
    acceptedAt: { type: Date, default: undefined },
    revokedAt: { type: Date, default: undefined },
    revokedReason: {
      type: String,
      enum: [
        'superseded',
        'role_changed',
        'user_deactivated',
        'manual_revocation',
        'clinic_changed',
      ],
      default: undefined,
    },
    supersededBy: { type: Schema.Types.ObjectId, ref: 'InvitationToken', default: undefined },
  },
  { timestamps: true, versionKey: false, bufferCommands: false }
);

invitationTokenSchema.index({ userId: 1, status: 1 });
invitationTokenSchema.index({ clinicId: 1, email: 1, status: 1 });

export const InvitationTokenModel = (models.InvitationToken ||
  model<InvitationToken>(
    'InvitationToken',
    invitationTokenSchema
  )) as import('mongoose').Model<InvitationToken>;
