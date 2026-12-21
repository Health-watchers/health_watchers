import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import bcrypt from 'bcryptjs';
import { UserModel } from './models/user.model';
import { InvitationTokenModel } from './models/invitation-token.model';
import {
  acceptInvitationSetup,
  hashInvitationToken,
  InvitationTokenError,
  issueInvitationToken,
  revokePendingInvitations,
  verifyInvitationToken,
} from './services/invitation-token.service';

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let mongod: MongoMemoryServer;

const CLINIC_A = new Types.ObjectId();
const CLINIC_B = new Types.ObjectId();
const ADMIN_ID = new Types.ObjectId();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await Promise.all([InvitationTokenModel.deleteMany({}), UserModel.deleteMany({})]);
  jest.restoreAllMocks();
});

async function createStaffUser(overrides: Record<string, unknown> = {}) {
  return UserModel.create({
    fullName: 'Dr. Ada Lovelace',
    email: `ada-${new Types.ObjectId()}@clinic.test`,
    password: 'TempPassword1!',
    role: 'DOCTOR',
    roleVersion: 0,
    clinicId: CLINIC_A,
    isActive: true,
    emailVerified: false,
    mustChangePassword: true,
    ...overrides,
  });
}

describe('InvitationTokenService (#2038)', () => {
  it('stores only a SHA-256 hash of the invitation token and completes setup once', async () => {
    const user = await createStaffUser();

    const issued = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'DOCTOR',
      invitedBy: ADMIN_ID,
    });

    const stored = await InvitationTokenModel.findById(issued.invitationId).lean();
    expect(stored).not.toBeNull();
    expect(stored?.tokenHash).toBe(hashInvitationToken(issued.rawToken));
    expect(stored?.tokenHash).not.toBe(issued.rawToken);
    expect(stored?.status).toBe('pending');
    expect(stored?.role).toBe('DOCTOR');
    expect(stored?.roleVersion).toBe(0);

    const accepted = await acceptInvitationSetup({
      token: issued.rawToken,
      newPassword: 'NewStrongPassword1!',
      fullName: 'Dr. Ada Byron',
    });

    expect(accepted).toEqual({
      userId: String(user._id),
      email: user.email,
      role: 'DOCTOR',
      clinicId: String(CLINIC_A),
    });

    const updatedUser = await UserModel.findById(user._id);
    expect(updatedUser?.mustChangePassword).toBe(false);
    expect(updatedUser?.emailVerified).toBe(true);
    expect(updatedUser?.fullName).toBe('Dr. Ada Byron');
    expect(await bcrypt.compare('NewStrongPassword1!', updatedUser!.password)).toBe(true);

    // Replaying the accepted token must fail.
    await expect(
      acceptInvitationSetup({
        token: issued.rawToken,
        newPassword: 'AnotherPassword1!',
      })
    ).rejects.toMatchObject({ code: 'ALREADY_ACCEPTED' });
  });

  it('rejects superseded invitation tokens when a newer invitation is issued', async () => {
    const user = await createStaffUser();

    const first = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'DOCTOR',
    });

    const second = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'DOCTOR',
    });

    const firstDoc = await InvitationTokenModel.findById(first.invitationId).lean();
    expect(firstDoc?.status).toBe('superseded');
    expect(firstDoc?.revokedReason).toBe('superseded');
    expect(String(firstDoc?.supersededBy)).toBe(second.invitationId);

    await expect(
      acceptInvitationSetup({
        token: first.rawToken,
        newPassword: 'NewStrongPassword1!',
      })
    ).rejects.toMatchObject({ code: 'SUPERSEDED_TOKEN', statusCode: 401 });

    await expect(
      acceptInvitationSetup({
        token: second.rawToken,
        newPassword: 'NewStrongPassword1!',
      })
    ).resolves.toMatchObject({ userId: String(user._id) });
  });

  it('revokes pending invitation tokens when clinician role changes', async () => {
    const user = await createStaffUser({ role: 'NURSE', roleVersion: 0 });

    const issued = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'NURSE',
      roleVersion: 0,
    });

    // Simulate clinician role change (NURSE -> DOCTOR) with roleVersion bump + revocation.
    user.role = 'DOCTOR';
    user.roleVersion = 1;
    user.roleChangedAt = new Date();
    await user.save();
    const { revokedCount } = await revokePendingInvitations(user._id, 'role_changed');

    expect(revokedCount).toBe(1);

    await expect(
      acceptInvitationSetup({
        token: issued.rawToken,
        newPassword: 'NewStrongPassword1!',
      })
    ).rejects.toMatchObject({ code: 'REVOKED_TOKEN', statusCode: 401 });
  });

  it('rejects old invitation token even if role is changed back to original role (roleVersion mismatch)', async () => {
    const user = await createStaffUser({ role: 'NURSE', roleVersion: 0 });

    const issued = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'NURSE',
      roleVersion: 0,
    });

    // Even if revokePendingInvitations was skipped and role flipped NURSE -> DOCTOR -> NURSE
    // while bumping roleVersion, verify/accept still rejects and revokes the stale token.
    user.role = 'NURSE';
    user.roleVersion = 2;
    await user.save();

    await expect(
      acceptInvitationSetup({
        token: issued.rawToken,
        newPassword: 'NewStrongPassword1!',
      })
    ).rejects.toMatchObject({ code: 'ROLE_CHANGED', statusCode: 401 });

    const tokenDoc = await InvitationTokenModel.findById(issued.invitationId).lean();
    expect(tokenDoc?.status).toBe('revoked');
    expect(tokenDoc?.revokedReason).toBe('role_changed');
  });

  it('rejects pending invitation if user role changed without explicit revocation', async () => {
    const user = await createStaffUser({ role: 'ASSISTANT', roleVersion: 0 });

    const issued = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'ASSISTANT',
      roleVersion: 0,
    });

    user.role = 'DOCTOR';
    await user.save();

    await expect(verifyInvitationToken(issued.rawToken)).rejects.toMatchObject({
      code: 'ROLE_CHANGED',
    });
  });

  it('rejects revoked, deactivated, expired, malformed, and cross-clinic tokens', async () => {
    const user = await createStaffUser();

    // Malformed
    await expect(verifyInvitationToken('not-a-valid-token')).rejects.toBeInstanceOf(
      InvitationTokenError
    );

    // Expired
    const expired = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'DOCTOR',
      ttlMs: -1000,
    });
    await expect(verifyInvitationToken(expired.rawToken)).rejects.toMatchObject({
      code: 'EXPIRED_TOKEN',
    });

    // Clinic mismatch
    const active = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'DOCTOR',
    });
    user.clinicId = CLINIC_B;
    await user.save();
    await expect(verifyInvitationToken(active.rawToken)).rejects.toMatchObject({
      code: 'CLINIC_MISMATCH',
    });

    // User deactivated
    user.clinicId = CLINIC_A;
    user.isActive = false;
    await user.save();
    const afterDeactivation = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'DOCTOR',
    });
    await expect(verifyInvitationToken(afterDeactivation.rawToken)).rejects.toMatchObject({
      code: 'USER_INACTIVE',
    });
  });

  it('allows at most one concurrent acceptInvitationSetup call to succeed', async () => {
    const user = await createStaffUser();
    const issued = await issueInvitationToken({
      userId: user._id,
      clinicId: CLINIC_A,
      email: user.email,
      role: 'DOCTOR',
    });

    const attempts = await Promise.allSettled([
      acceptInvitationSetup({ token: issued.rawToken, newPassword: 'PasswordOne1!' }),
      acceptInvitationSetup({ token: issued.rawToken, newPassword: 'PasswordTwo2!' }),
      acceptInvitationSetup({ token: issued.rawToken, newPassword: 'PasswordThree3!' }),
    ]);

    const succeeded = attempts.filter((r) => r.status === 'fulfilled');
    const failed = attempts.filter((r) => r.status === 'rejected');

    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(2);
  });
});
