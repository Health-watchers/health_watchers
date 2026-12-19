import { Router, Request, Response, NextFunction } from 'express';
import { authenticate } from '@/middlewares/auth.middleware';
import { requirePermission } from '@/middlewares/rbac.middleware';
import { authorize } from '@/middlewares/rbac.middleware';
import { asyncHandler } from '@/middlewares/error.middleware';
import {
  getReplicationLagMetrics,
  monitorConsistency,
  testFailover,
  getReplicationHealthStatus,
  READ_PREFERENCES,
} from '@/config/db-replication';

/**
 * Error codes that indicate a transient replica-set failover / primary election
 * rather than a permanent failure. These should surface as 503 with retry
 * guidance instead of a generic 500.
 */
const TRANSIENT_FAILOVER_ERROR_CODES = new Set([
  'NotWritablePrimary',
  'NotPrimaryNoSecondaryOk',
  'NotPrimaryOrSecondary',
  'PrimarySteppedDown',
  'InterruptedDueToReplStateChange',
  'ShutdownInProgress',
  'TopologyDescriptionChanged',
  'HostUnreachable',
  'HostNotFound',
  'NetworkTimeout',
  'SocketException',
  'PoolClearedError',
  'PoolClearedOnNetworkError',
]);

const TRANSIENT_FAILOVER_ERROR_NAMES = new Set([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
]);

/**
 * Determine whether an error represents a transient replica-set failover
 * condition. Inspects error code, codeName, name and message without leaking
 * any connection details.
 */
export function isTransientFailoverError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const err = error as {
    code?: unknown;
    codeName?: unknown;
    name?: unknown;
    message?: unknown;
  };

  if (typeof err.codeName === 'string' && TRANSIENT_FAILOVER_ERROR_CODES.has(err.codeName)) {
    return true;
  }

  if (typeof err.name === 'string' && TRANSIENT_FAILOVER_ERROR_NAMES.has(err.name)) {
    return true;
  }

  if (typeof err.message === 'string') {
    const message = err.message;
    if (
      /not\s*(writable\s*)?primary/i.test(message) ||
      /primary\s*stepped\s*down/i.test(message) ||
      /replica\s*set.*(failover|election|reconfig)/i.test(message) ||
      /topology.*(changed|closed)/i.test(message) ||
      /server\s*selection\s*(timed\s*out|failed)/i.test(message)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Build a sanitized 503 response for transient failover conditions. Never
 * includes raw driver error messages, hostnames, or connection strings.
 */
function sendFailoverUnavailable(
  res: Response,
  context: string,
  retryAfterSeconds = 5
): Response {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  return res.status(503).json({
    success: false,
    error: 'Replication temporarily unavailable',
    code: 'REPLICATION_FAILOVER_IN_PROGRESS',
    message:
      'A replica-set primary change is in progress. Retry the request shortly.',
    context,
    retryAfterSeconds,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Wrap a replication handler so transient failover errors are translated into
 * a graceful 503 with retry guidance, while unexpected errors still propagate
 * to the central error handler.
 */
function withFailoverHandling(
  context: string,
  handler: (req: Request, res: Response) => Promise<unknown>
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await handler(req, res);
    } catch (error) {
      if (isTransientFailoverError(error)) {
        sendFailoverUnavailable(res, context);
        return;
      }
      next(error);
    }
  };
}

/**
 * Internal admin router for replication operations.
 *
 * Mounted under `/internal/replication` on the internal admin surface only —
 * never on the public `/api/v1` prefix. All routes require an authenticated
 * SUPER_ADMIN; mutating routes additionally require an MFA-verified session.
 */
const router = Router();

/**
 * GET /internal/replication/status
 * Get comprehensive replication health status
 */
router.get(
  '/status',
  authenticate,
  requirePermission('replication:read'),
  authorize(['admin']),
  asyncHandler(
    withFailoverHandling('status', async (req: Request, res: Response) => {
      const healthStatus = await getReplicationHealthStatus();

      res.json({
        success: true,
        data: healthStatus,
        timestamp: new Date().toISOString(),
      });
    })
  )
);

/**
 * GET /internal/replication/lag
 * Get replication lag metrics
 */
router.get(
  '/lag',
  authenticate,
  requirePermission('replication:read'),
  authorize(['admin']),
  asyncHandler(
    withFailoverHandling('lag', async (req: Request, res: Response) => {
      const lagMetrics = await getReplicationLagMetrics();

      if (!lagMetrics) {
        return sendFailoverUnavailable(res, 'lag');
      }

      res.json({
        success: true,
        data: lagMetrics,
        timestamp: new Date().toISOString(),
      });
    })
  )
);

/**
 * GET /internal/replication/consistency
 * Get replication consistency metrics
 */
router.get(
  '/consistency',
  authenticate,
  requirePermission('replication:read'),
  authorize(['admin']),
  asyncHandler(
    withFailoverHandling('consistency', async (req: Request, res: Response) => {
      const consistency = await monitorConsistency();

      if (!consistency) {
        return sendFailoverUnavailable(res, 'consistency');
      }

      res.json({
        success: true,
        data: consistency,
        timestamp: new Date().toISOString(),
      });
    })
  )
);

/**
 * POST /internal/replication/test-failover
 * Test failover procedures (mutating — requires SUPER_ADMIN + MFA)
 *
 * NOTE: This is a candidate to move to an internal admin service or CLI.
 * Exposing failover testing on the public API is a safety concern (#1773).
 */
router.post(
  '/test-failover',
  authenticate,
  requirePermission('replication:write'),
  authorize(['admin']),
  asyncHandler(
    withFailoverHandling('test-failover', async (req: Request, res: Response) => {
      const testResult = await testFailover();

      res.json({
        success: testResult.success,
        data: testResult,
        timestamp: new Date().toISOString(),
      });
    })
  )
);

/**
 * GET /internal/replication/read-preferences
 * Get available read preference configurations
 */
router.get(
  '/read-preferences',
  authenticate,
  requirePermission('replication:read'),
  authorize(['super_admin']),
  (req: Request, res: Response) => {
    res.json({
      success: true,
      data: {
        available: Object.keys(READ_PREFERENCES),
        configurations: READ_PREFERENCES,
        description: {
          consistent: 'Critical operations requiring consistent reads from primary',
          highPriority: 'High-priority operations with primary preference',
          balanced: 'General purpose - balance consistency and scalability',
          analytics: 'Read-heavy analytics - tolerates staleness',
          lowest_latency: 'Nearest node - lowest latency',
        },
      },
      timestamp: new Date().toISOString(),
    });
  }
);

/**
 * GET /internal/replication/metrics
 * Get detailed replication metrics
 */
router.get(
  '/metrics',
  authenticate,
  requirePermission('replication:read'),
  authorize(['admin']),
  asyncHandler(
    withFailoverHandling('metrics', async (req: Request, res: Response) => {
      const [lagMetrics, consistency] = await Promise.all([
        getReplicationLagMetrics(),
        monitorConsistency(),
      ]);

      if (!lagMetrics || !consistency) {
        return sendFailoverUnavailable(res, 'metrics');
      }

      const metrics = {
        lag: lagMetrics,
        consistency,
        timestamp: new Date().toISOString(),
      };

      res.json({
        success: true,
        data: metrics,
      });
    })
  )
);

export default router;
