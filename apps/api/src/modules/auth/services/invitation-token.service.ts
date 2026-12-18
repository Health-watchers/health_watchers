import crypto from 'crypto';
import { Types } from 'mongoose';
import logger from '@api/utils/logger';
import { AppRole } from '@api/types/express';
import { UserModel } from '../models/user.model';
import {
  InvitationTokenModel,
  type InvitationRevocationReason,
  type InvitationToken,
} from '../models/invitation-token.model';

export const DEFAULT_INVITATION_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours
const HEX_TOKEN_REGEX = /^[a-f0-9]{64}$/i;

export class InvitationTokenError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_TOKEN'
      | 'EXPIRED_TOKEN'
      | 'REVOKED_TOKEN'
      | 'SUPERSEDED_TOKEN'
      | 'ALREADY_ACCEPTED'
      | 'ROLE_CHANGED'
      | 'USER_INACTIVE'
      | 'CLINIC_MISMATCH',
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
    this.name = 'InvitationTokenError';
  }
}

export function hashInvitationToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function isDisconnectedMongooseError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.includes('Client must be connected') ||
    err.message.includes('before initial connection') ||
    err.message.includes('buffering timed out')
  );
}

export interface IssueInvitationInput {
  userId: string | Types.ObjectId;
  clinicId: string | Types.ObjectId;
  email: string;
  role: AppRole;
  roleVersion?: number;
  invitedBy?: string | Types.ObjectId;
  ttlMs?: number;
}

export interface IssuedInvitation {
  rawToken: string;
  invitationId: string;
  role: AppRole;
  roleVersion: number;
  expiresAt: Date;
}

/**
 * Issue a new single-use invitation token for a staff user, atomically
 * superseding any previously pending invitations for that user.
 */
export async function issueInvitationToken(
  input: IssueInvitationInput
): Promise<IssuedInvitation> {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashInvitationToken(rawToken);
  const ttlMs = input.ttlMs ?? DEFAULT_INVITATION_TTL_MS;
  const expiresAt = new Date(Date.now() + ttlMs);
  const now = new Date();

  let effectiveRoleVersion = input.roleVersion;
  if (effectiveRoleVersion === undefined) {
    const user = await UserModel.findById(input.userId)
      .select('roleVersion')
      .lean<{ roleVersion?: number } | null>();
    effectiveRoleVersion = user?.roleVersion ?? 0;
  }

  const created = await InvitationTokenModel.create({
    userId: input.userId,
    clinicId: input.clinicId,
    email: input.email.toLowerCase().trim(),
    role: input.role,
    roleVersion: effectiveRoleVersion,
    tokenHash,
    status: 'pending',
    ...(input.invitedBy !== undefined ? { invitedBy: input.invitedBy } : {}),
    expiresAt,
  });

  // Supersede every prior pending token for this user so only the latest link works.
  await InvitationTokenModel.updateMany(
    {
      userId: input.userId,
      _id: { $ne: created._id },
      status: 'pending',
    },
    {
      $set: {
        status: 'superseded',
        revokedAt: now,
        revokedReason: 'superseded',
        supersededBy: created._id,
      },
    }
  );

  if (typeof UserModel.updateOne === 'function') {
    await UserModel.updateOne(
      { _id: input.userId },
      {
        $set: {
          invitationTokenHash: tokenHash,
          invitationTokenExpiresAt: expiresAt,
        },
      }
    ).catch(() => undefined);
  }

  logger.info(
    {
      userId: String(input.userId),
      clinicId: String(input.clinicId),
      invitationId: String(created._id),
      role: input.role,
      roleVersion: effectiveRoleVersion,
    },
    '[invitation-token] Invitation issued'
  );

  return {
    rawToken,
    invitationId: String(created._id),
    role: input.role,
    roleVersion: effectiveRoleVersion,
    expiresAt,
  };
}

/**
 * Revoke all pending invitation tokens for a user (e.g. after clinician role
 * changes, clinic transfer, deactivation, or explicit admin revocation).
 */
export async function revokePendingInvitations(
  userId: string | Types.ObjectId,
  reason: InvitationRevocationReason,
  options: { clearUserFields?: boolean } = {}
): Promise<{ revokedCount: number }> {
  const now = new Date();
  let revokedCount = 0;

  try {
    const result = await InvitationTokenModel.updateMany(
      { userId, status: 'pending' },
      {
        $set: {
          status: 'revoked',
          revokedAt: now,
          revokedReason: reason,
        },
      }
    );
    revokedCount = result.modifiedCount ?? 0;
  } catch (err) {
    if (!isDisconnectedMongooseError(err)) {
      throw err;
    }
    return { revokedCount: 0 };
  }

  if (options.clearUserFields !== false && typeof UserModel.updateOne === 'function') {
    await UserModel.updateOne(
      { _id: userId },
      {
        $unset: {
          invitationTokenHash: 1,
          invitationTokenExpiresAt: 1,
        },
      }
    ).catch(() => undefined);
  }

  logger.info(
    { userId: String(userId), reason, revokedCount },
    '[invitation-token] Pending invitations revoked'
  );

  return { revokedCount };
}

export interface VerifyInvitationResult {
  invitation: InvitationToken & { _id: Types.ObjectId };
  user: {
    _id: Types.ObjectId;
    email: string;
    fullName: string;
    role: AppRole;
    roleVersion?: number;
    clinicId: Types.ObjectId;
    isActive: boolean;
  };
}

/**
 * Verify an invitation token without consuming it. Rejects malformed, expired,
 * superseded, revoked, already-accepted, or role-divergent tokens.
 */
export async function verifyInvitationToken(rawToken: string): Promise<VerifyInvitationResult> {
  if (!rawToken || !HEX_TOKEN_REGEX.test(rawToken)) {
    throw new InvitationTokenError('INVALID_TOKEN', 'Invalid invitation token');
  }

  const tokenHash = hashInvitationToken(rawToken);
  const invitation = await InvitationTokenModel.findOne({ tokenHash }).lean<
    (InvitationToken & { _id: Types.ObjectId }) | null
  >();

  if (!invitation) {
    throw new InvitationTokenError('INVALID_TOKEN', 'Invalid or unknown invitation token');
  }

  if (invitation.status === 'superseded') {
    throw new InvitationTokenError(
      'SUPERSEDED_TOKEN',
      'Invitation token has been superseded by a newer invitation',
      401
    );
  }

  if (invitation.status === 'revoked') {
    throw new InvitationTokenError(
      'REVOKED_TOKEN',
      'Invitation token has been revoked',
      401
    );
  }

  if (invitation.status === 'accepted') {
    throw new InvitationTokenError(
      'ALREADY_ACCEPTED',
      'Invitation token has already been used'
    );
  }

  if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
    throw new InvitationTokenError('EXPIRED_TOKEN', 'Invitation token has expired', 401);
  }

  const user = await UserModel.findById(invitation.userId);
  if (!user) {
    throw new InvitationTokenError('INVALID_TOKEN', 'Invited user no longer exists', 401);
  }

  if (!user.isActive) {
    throw new InvitationTokenError('USER_INACTIVE', 'Invited account is inactive', 403);
  }

  if (String(user.clinicId) !== String(invitation.clinicId)) {
    await revokePendingInvitations(invitation.userId, 'clinic_changed');
    throw new InvitationTokenError(
      'CLINIC_MISMATCH',
      'Invitation is no longer valid for this clinic',
      403
    );
  }

  const currentRoleVersion = user.roleVersion ?? 0;
  if (user.role !== invitation.role || currentRoleVersion !== invitation.roleVersion) {
    // Defense-in-depth: revoke stale pending invitation if role changed outside the normal hook.
    await InvitationTokenModel.updateOne(
      { _id: invitation._id, status: 'pending' },
      {
        $set: {
          status: 'revoked',
          revokedAt: new Date(),
          revokedReason: 'role_changed',
        },
      }
    );
    throw new InvitationTokenError(
      'ROLE_CHANGED',
      'Invitation token was revoked because the clinician role changed',
      401
    );
  }

  return {
    invitation,
    user: {
      _id: user._id as Types.ObjectId,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      roleVersion: currentRoleVersion,
      clinicId: user.clinicId,
      isActive: user.isActive,
    },
  };
}

export interface AcceptInvitationInput {
  token: string;
  newPassword: string;
  fullName?: string;
}

export interface AcceptInvitationResult {
  userId: string;
  email: string;
  role: AppRole;
  clinicId: string;
}

/**
 * Complete account setup using a valid invitation token.
 * Atomically claims the token to prevent concurrent replay and enforces that
 * the user's role and roleVersion still match the invitation snapshot.
 */
export async function acceptInvitationSetup(
  input: AcceptInvitationInput
): Promise<AcceptInvitationResult> {
  const { invitation } = await verifyInvitationToken(input.token);
  const now = new Date();

  // Atomically claim the single-use pending invitation.
  const claimed = await InvitationTokenModel.findOneAndUpdate(
    {
      _id: invitation._id,
      status: 'pending',
      expiresAt: { $gt: now },
      roleVersion: invitation.roleVersion,
    },
    {
      $set: {
        status: 'accepted',
        acceptedAt: now,
      },
    },
    { new: true }
  ).lean<InvitationToken | null>();

  if (!claimed) {
    throw new InvitationTokenError(
      'REVOKED_TOKEN',
      'Invitation token is no longer valid or has already been used',
      401
    );
  }

  const user = await UserModel.findById(invitation.userId);
  if (!user || !user.isActive) {
    throw new InvitationTokenError('USER_INACTIVE', 'Invited account is inactive', 403);
  }

  if (
    user.role !== invitation.role ||
    (user.roleVersion ?? 0) !== invitation.roleVersion ||
    String(user.clinicId) !== String(invitation.clinicId)
  ) {
    await InvitationTokenModel.updateOne(
      { _id: invitation._id },
      {
        $set: {
          status: 'revoked',
          revokedAt: new Date(),
          revokedReason: 'role_changed',
        },
      }
    );
    throw new InvitationTokenError(
      'ROLE_CHANGED',
      'Invitation token was revoked because the clinician role changed',
      401
    );
  }

  user.password = input.newPassword;
  user.mustChangePassword = false;
  user.emailVerified = true;
  user.invitationTokenHash = undefined;
  user.invitationTokenExpiresAt = undefined;
  if (input.fullName !== undefined) {
    user.fullName = input.fullName;
  }
  await user.save();

  logger.info(
    {
      userId: String(user._id),
      clinicId: String(user.clinicId),
      role: user.role,
    },
    '[invitation-token] Account setup completed via invitation'
  );

  return {
    userId: String(user._id),
    email: user.email,
    role: user.role,
    clinicId: String(user.clinicId),
  };
}
