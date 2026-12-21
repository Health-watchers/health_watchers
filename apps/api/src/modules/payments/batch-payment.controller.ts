import { Router, Request, Response } from 'express';
import { authenticate, requireRoles } from '@api/middlewares/auth.middleware';
import { validateRequest as validate } from '@api/middlewares/validate.middleware';
import { asyncHandler } from '@api/utils/asyncHandler';
import { Errors } from '@api/utils/errors';
import { batchPaymentService } from './batch-payment.service';
import { IBatchPayment } from './models/batch-payment.model';
import { confirmBatchPaymentSchema, createBatchPaymentSchema } from './batch-payment.validation';

const router = Router();

function toPlainBatch(batch: IBatchPayment): Record<string, unknown> {
  const maybeDoc = batch as IBatchPayment & { toObject?: () => Record<string, unknown> };
  return typeof maybeDoc.toObject === 'function'
    ? maybeDoc.toObject()
    : (batch as unknown as Record<string, unknown>);
}

// POST /api/v1/payments/batch
router.post(
  '/',
  authenticate,
  requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN'),
  validate({ body: createBatchPaymentSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const user = req.user!;
    const batch = await batchPaymentService.createBatch(req.body, user);

    return res.status(201).json({
      status: 'success',
      data: {
        ...toPlainBatch(batch),
        summary: batchPaymentService.getBatchSummary(batch),
      },
    });
  })
);

// GET /api/v1/payments/batch/:batchId
router.get(
  '/:batchId',
  authenticate,
  requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN'),
  asyncHandler(async (req: Request, res: Response) => {
    const user = req.user!;
    const batchId = req.params.batchId!;
    const batch = await batchPaymentService.getBatch(batchId, user.clinicId);

    if (!batch) {
      throw Errors.payment.notFound(batchId);
    }

    return res.json({
      status: 'success',
      data: {
        ...toPlainBatch(batch),
        summary: batchPaymentService.getBatchSummary(batch),
      },
    });
  })
);

// POST /api/v1/payments/batch/:batchId/confirm
router.post(
  '/:batchId/confirm',
  authenticate,
  requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN'),
  validate({ body: confirmBatchPaymentSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const user = req.user!;
    const batchId = req.params.batchId!;
    const batch = await batchPaymentService.confirmBatch(batchId, user.clinicId, req.body.txHash);

    return res.json({
      status: 'success',
      data: {
        ...toPlainBatch(batch),
        summary: batchPaymentService.getBatchSummary(batch),
      },
    });
  })
);

// POST /api/v1/payments/batch/:batchId/cancel
router.post(
  '/:batchId/cancel',
  authenticate,
  requireRoles('CLINIC_ADMIN', 'SUPER_ADMIN'),
  asyncHandler(async (req: Request, res: Response) => {
    const user = req.user!;
    const batchId = req.params.batchId!;
    const batch = await batchPaymentService.cancelBatch(batchId, user.clinicId);

    if (!batch) {
      throw Errors.payment.notFound(batchId);
    }

    return res.json({
      status: 'success',
      data: {
        ...toPlainBatch(batch),
        summary: batchPaymentService.getBatchSummary(batch),
      },
    });
  })
);

export const batchPaymentRouter = router;
