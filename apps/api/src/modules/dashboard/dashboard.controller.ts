import { Request, Response } from 'express';
import { PatientModel } from '../patients/models/patient.model';
import { EncounterModel } from '../encounters/encounter.model';
import { PaymentRecordModel } from '../payments/models/payment-record.model';
import { UserModel } from '../auth/models/user.model';
import { dashboardStampedeGuard } from '../caching/cache-stampede.service';

const STATS_TTL = 300; // 5 minutes

/** Canonical cache key used by dashboard + all invalidation callers. */
export function dashboardCacheKey(clinicId: string, doctorUserId?: string) {
  return doctorUserId
    ? `${clinicId}:dashboard:stats:doctor:${doctorUserId}`
    : `${clinicId}:dashboard:stats`;
}

/**
 * GET /api/v1/dashboard/stats
 * ?refresh=true forces a cache bypass and repopulates the cache.
 */
export async function getStats(req: Request, res: Response) {
  try {
    const clinicId = req.user?.clinicId;
    if (!clinicId) {
      return res
        .status(400)
        .json({ error: 'Bad Request', message: 'Clinic ID not found in user context' });
    }

    const forceRefresh = req.query.refresh === 'true';
    const role = req.user?.role;
    const userId = req.user?.userId;
    const key = dashboardCacheKey(
      String(clinicId),
      role === 'DOCTOR' && userId ? String(userId) : undefined
    );

    const body = await dashboardStampedeGuard.getOrLoad(
      key,
      STATS_TTL,
      async () => {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const now = new Date();

        // Build follow-up filter based on role
        const followUpFilter: Record<string, unknown> = {
          clinicId,
          followUpRequired: true,
          followUpCompleted: false,
          followUpDate: { $lte: now },
        };
        if (role === 'DOCTOR' && userId) {
          followUpFilter.attendingDoctorId = userId;
        }

        const [
          todayPatients,
          todayEncounters,
          pendingPayments,
          activeDoctors,
          recentPatients,
          todayEncountersList,
          pendingPaymentsList,
          followUpsDue,
          followUpsDueCount,
        ] = await Promise.all([
          PatientModel.countDocuments({ clinicId, createdAt: { $gte: today } }),
          EncounterModel.countDocuments({ clinicId, createdAt: { $gte: today } }),
          PaymentRecordModel.countDocuments({ clinicId, status: 'pending' }),
          UserModel.countDocuments({ clinicId, role: 'DOCTOR', isActive: true }),
          PatientModel.find({ clinicId }).sort({ createdAt: -1 }).limit(5).lean(),
          EncounterModel.find({ clinicId, createdAt: { $gte: today } })
            .sort({ createdAt: -1 })
            .limit(5)
            .lean(),
          PaymentRecordModel.find({ clinicId, status: 'pending' })
            .sort({ createdAt: -1 })
            .limit(5)
            .lean(),
          EncounterModel.find(followUpFilter).sort({ followUpDate: 1 }).limit(5).lean(),
          EncounterModel.countDocuments(followUpFilter),
        ]);

        return {
          status: 'success',
          data: {
            stats: { todayPatients, todayEncounters, pendingPayments, activeDoctors },
            recentPatients,
            todayEncounters: todayEncountersList,
            pendingPayments: pendingPaymentsList,
            followUpsDue,
            followUpsDueCount,
          },
        };
      },
      { forceRefresh }
    );

    return res.json(body);
  } catch (error) {
    return res.status(500).json({
      error: 'Internal Server Error',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}
