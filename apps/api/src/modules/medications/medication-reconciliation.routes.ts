import { Router } from 'express';
import { authenticate, requireRoles } from '@api/middlewares/auth.middleware';
import { clinicScope } from '@api/middlewares/clinic-scope.middleware';
import { validateRequest } from '@api/middlewares/validate.middleware';
import { asyncHandler } from '@api/utils/asyncHandler';
import {
  listMedications,
  listMedicationsQuerySchema,
  reconcileMedications,
  reconcileMedicationsBodySchema,
} from './medication-reconciliation.controller';

const router = Router();

router.use(authenticate);
router.use(clinicScope);

const CLINICAL_STAFF = requireRoles('DOCTOR', 'NURSE', 'CLINIC_ADMIN');

router.get(
  '/',
  CLINICAL_STAFF,
  validateRequest({ query: listMedicationsQuerySchema }),
  asyncHandler(listMedications)
);

router.post(
  '/reconcile',
  CLINICAL_STAFF,
  validateRequest({ body: reconcileMedicationsBodySchema }),
  asyncHandler(reconcileMedications)
);

export default router;
