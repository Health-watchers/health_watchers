import { Router, Request, Response } from 'express';
import { Error as MongooseError } from 'mongoose';
import { ApiErrorCode } from '@health-watchers/types';
import { asyncHandler } from '../../utils/asyncHandler';
import { authenticate } from '@api/middlewares/auth.middleware';
import { validateRequest } from '@api/middlewares/validate.middleware';
import logger from '@api/utils/logger';
import { PatientModel } from './models/patient.model';
import { paginate } from '../../utils/paginate';
import { patientSearchQuerySchema } from './patients.validation';
import { toPatientResponse } from './patients.transformer';

const router = Router();
router.use(authenticate);

function handleSearchFailure(req: Request, res: Response, err: unknown) {
  const errName = err instanceof Error ? err.name : 'UnknownError';
  logger.error(
    {
      requestId: req.requestId,
      clinicId: req.user?.clinicId,
      errorName: errName,
    },
    'Patient search request failed'
  );

  if (err instanceof MongooseError.CastError || err instanceof MongooseError.ValidationError) {
    return res.status(400).json({
      error: 'ValidationError',
      code: ApiErrorCode.VALIDATION_ERROR,
      message: 'Invalid patient search parameters',
      requestId: req.requestId,
    });
  }

  return res.status(500).json({
    error: 'InternalError',
    code: ApiErrorCode.INTERNAL_SERVER_ERROR,
    message: 'Patient search failed. Please try again later.',
    requestId: req.requestId,
  });
}

/**
 * GET /patients/search - Full-text patient search
 */
router.get(
  '/search',
  validateRequest({ query: patientSearchQuerySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { q, page = '1', limit = '20', clinicId: queryClinicId } = req.query;
    const page_num = Math.max(1, parseInt(page as string, 10) || 1);
    const limit_num = Math.min(100, Math.max(1, parseInt(limit as string, 10) || 20));

    const clinicId =
      req.user!.role === 'SUPER_ADMIN' && queryClinicId ? queryClinicId : req.user!.clinicId;

    const filter: Record<string, unknown> = { isActive: true, clinicId };

    const sanitizedQuery = typeof q === 'string' ? q.trim().slice(0, 100) : '';
    if (sanitizedQuery) {
      filter.$text = { $search: sanitizedQuery };
    }

    try {
      const result = await paginate(PatientModel, filter, page_num, limit_num, { createdAt: -1 });

      return res.json({
        status: 'success',
        data: result.data.map(toPatientResponse),
        pagination: result.pagination ?? (result as { meta?: unknown }).meta,
      });
    } catch (err) {
      return handleSearchFailure(req, res, err);
    }
  })
);

/**
 * GET /patients/by-ssn/:ssn - Lookup patient by SSN
 */
router.get(
  '/by-ssn/:ssn',
  asyncHandler(async (req: Request, res: Response) => {
    const ssn = typeof req.params.ssn === 'string' ? req.params.ssn.trim() : '';
    if (!ssn || ssn.length > 64) {
      return res.status(400).json({
        error: 'ValidationError',
        code: ApiErrorCode.VALIDATION_ERROR,
        message: 'Invalid patient identifier format',
        requestId: req.requestId,
      });
    }

    const clinicId = req.user!.clinicId;

    try {
      const patient = await PatientModel.findOne({
        ssn,
        clinicId,
        isActive: true,
      }).lean();

      if (!patient) {
        return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
      }

      return res.json({ status: 'success', data: toPatientResponse(patient) });
    } catch (err) {
      return handleSearchFailure(req, res, err);
    }
  })
);

/**
 * GET /patients/by-mrn/:mrn - Lookup patient by medical record number
 */
router.get(
  '/by-mrn/:mrn',
  asyncHandler(async (req: Request, res: Response) => {
    const mrn = typeof req.params.mrn === 'string' ? req.params.mrn.trim() : '';
    if (!mrn || mrn.length > 64) {
      return res.status(400).json({
        error: 'ValidationError',
        code: ApiErrorCode.VALIDATION_ERROR,
        message: 'Invalid patient identifier format',
        requestId: req.requestId,
      });
    }

    const clinicId = req.user!.clinicId;

    try {
      const patient = await PatientModel.findOne({
        mrn,
        clinicId,
        isActive: true,
      }).lean();

      if (!patient) {
        return res.status(404).json({ error: 'NotFound', message: 'Patient not found' });
      }

      return res.json({ status: 'success', data: toPatientResponse(patient) });
    } catch (err) {
      return handleSearchFailure(req, res, err);
    }
  })
);

export const patientsSearchRouter = router;
