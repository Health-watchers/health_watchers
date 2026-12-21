import { Request, Response, NextFunction } from 'express';
import { SubscriptionModel } from '../modules/subscriptions/subscription.model';
import { UsageModel } from '../modules/subscriptions/usage.model';
import { TIER_LIMITS, hasFeature, FeatureKey } from '../modules/subscriptions/subscription.tiers';
import { createNotification } from '../modules/notifications/notification.service';
import { UserModel } from '../modules/auth/models/user.model';
import logger from '../utils/logger';

type LimitKey = 'patients' | 'encounters' | 'ai' | 'doctors' | 'users';

interface CachedEntitlement {
  tier: string;
  status: string;
  planVersion: string;
  expiresAt: number;
}

const ENTITLEMENT_CACHE_TTL_MS = 30_000;
const entitlementCache = new Map<string, CachedEntitlement>();

function entitlementCacheKey(clinicId: string): string {
  return `subscription:entitlement:${clinicId}`;
}

function planVersionOf(subscription: { updatedAt?: Date | string; planVersion?: string }): string {
  if (subscription.planVersion) return String(subscription.planVersion);
  const updatedAt = subscription.updatedAt;
  if (updatedAt instanceof Date) return String(updatedAt.getTime());
  if (typeof updatedAt === 'string') return updatedAt;
  return '';
}

export function invalidateSubscriptionEntitlementCache(clinicId: string): void {
  entitlementCache.delete(entitlementCacheKey(clinicId));
}

export function clearSubscriptionEntitlementCache(): void {
  entitlementCache.clear();
}

async function resolveEntitlement(clinicId: string) {
  const key = entitlementCacheKey(clinicId);
  const cached = entitlementCache.get(key);
  const now = Date.now();

  if (cached && cached.expiresAt > now) {
    // Verify the cached entitlement is still current against the persisted plan.
    const latest = await SubscriptionModel.findOne({ clinicId }).lean();
    if (!latest) {
      entitlementCache.delete(key);
      return null;
    }
    const latestVersion = planVersionOf(latest as { updatedAt?: Date; planVersion?: string });
    if (latestVersion && latestVersion === cached.planVersion) {
      return { tier: cached.tier, status: cached.status };
    }
    entitlementCache.delete(key);
  }

  const subscription = await SubscriptionModel.findOne({ clinicId }).lean();
  if (!subscription) {
    entitlementCache.delete(key);
    return null;
  }

  const tier = subscription.tier;
  const status = subscription.status;
  if (!tier || !(tier in TIER_LIMITS)) {
    // Malformed or unknown plan: fail safely without caching.
    entitlementCache.delete(key);
    return { tier, status, malformed: true as const };
  }

  entitlementCache.set(key, {
    tier,
    status,
    planVersion: planVersionOf(subscription as { updatedAt?: Date; planVersion?: string }),
    expiresAt: now + ENTITLEMENT_CACHE_TTL_MS,
  });

  return { tier, status };
}

export function checkSubscriptionLimit(resource: LimitKey) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const clinicId = req.user?.clinicId;
    if (!clinicId) return next();

    const subscription = await resolveEntitlement(clinicId);
    if (!subscription) return next();

    if ('malformed' in subscription && subscription.malformed) {
      return res.status(402).json({
        error: 'SubscriptionPlanUnavailable',
        message: 'Your subscription plan could not be determined. Please contact support.',
        upgradeUrl: '/settings?section=subscription',
      });
    }

    if (subscription.status === 'suspended') {
      return res.status(402).json({
        error: 'AccountSuspended',
        message:
          'Your account has been suspended due to non-payment. Please update your billing information.',
        upgradeUrl: '/settings?section=subscription',
      });
    }

    const limits = TIER_LIMITS[subscription.tier];
    const now = new Date();
    const usage = await UsageModel.findOne({
      clinicId,
      periodStart: { $lte: now },
      periodEnd: { $gte: now },
    });

    const current = usage ?? {
      patientCount: 0,
      encounterCount: 0,
      aiRequestCount: 0,
      doctorCount: 0,
      userCount: 0,
    };

    const checks: Record<LimitKey, { count: number; limit: number; label: string }> = {
      patients: { count: current.patientCount, limit: limits.maxPatients, label: 'patient' },
      encounters: {
        count: current.encounterCount,
        limit: limits.maxEncountersPerMonth,
        label: 'encounter',
      },
      ai: {
        count: current.aiRequestCount,
        limit: limits.maxAiRequestsPerMonth,
        label: 'AI request',
      },
      doctors: { count: current.doctorCount, limit: limits.maxDoctors, label: 'doctor' },
      users: { count: current.userCount, limit: limits.maxDoctors, label: 'user' },
    };

    const { count, limit, label } = checks[resource];
    const usagePercent = limit !== Infinity ? (count / limit) * 100 : 0;

    if (limit !== Infinity && count >= limit) {
      // Record metric for limit violation
      try {
        const { subscriptionLimitViolations } = await import('../services/metrics.service');
        subscriptionLimitViolations.inc({ tier: subscription.tier, resource });
      } catch (e) {
        // Metric service may not be available
      }

      return res.status(402).json({
        error: 'SubscriptionLimitExceeded',
        message: `You have reached the ${label} limit for your ${subscription.tier} plan.`,
        limit,
        current: count,
        tier: subscription.tier,
        upgradeUrl: '/settings?section=subscription',
      });
    }

    // Send warning notification at 80% usage
    if (limit !== Infinity && usagePercent >= 80 && usagePercent < 90) {
      try {
        const admins = await UserModel.find({
          clinicId,
          role: 'CLINIC_ADMIN',
          isActive: true,
        }).lean();
        for (const admin of admins) {
          await createNotification({
            userId: admin._id,
            clinicId,
            type: 'subscription_warning',
            title: 'Subscription Limit Warning',
            message: `Your clinic is at ${Math.round(usagePercent)}% of the ${label} limit for your ${subscription.tier} plan. Consider upgrading.`,
            link: '/settings?section=subscription',
            metadata: { resource, current, limit, usagePercent },
          });
        }
      } catch (err) {
        logger.error(
          { err, clinicId, resource },
          'Failed to send subscription warning notification'
        );
      }
    }

    return next();
  };
}

export function requireFeature(feature: FeatureKey) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const clinicId = req.user?.clinicId;
    if (!clinicId) return next();

    const subscription = await resolveEntitlement(clinicId);
    if (!subscription) return next();

    if ('malformed' in subscription && subscription.malformed) {
      return res.status(402).json({
        error: 'SubscriptionPlanUnavailable',
        message: 'Your subscription plan could not be determined. Please contact support.',
        upgradeUrl: '/settings?section=subscription',
      });
    }

    if (subscription.status === 'suspended') {
      return res.status(402).json({
        error: 'AccountSuspended',
        message:
          'Your account has been suspended due to non-payment. Please update your billing information.',
        upgradeUrl: '/settings?section=subscription',
      });
    }

    if (!hasFeature(subscription.tier, feature)) {
      return res.status(402).json({
        error: 'FeatureNotAvailable',
        message: `The ${feature} feature is not available on your ${subscription.tier} plan.`,
        feature,
        tier: subscription.tier,
        upgradeUrl: '/settings?section=subscription',
      });
    }

    return next();
  };
}
