import { Request, Response } from 'express';
import { z } from 'zod';
import { PatientModel } from '@api/modules/patients/models/patient.model';
import {
  MedicationConflictError,
  MedicationValidationError,
  medicationReconciliationService,
} from './medication-reconciliation.service';

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const reconcileMedicationsBodySchema = z.object({
  patientId: z.string().regex(objectIdRegex, 'Invalid patientId'),
  encounterId: z.string().regex(objectIdRegex, 'Invalid encounterId').optional(),
  prescribingDoctorId: z.string().regex(objectIdRegex, 'Invalid prescribingDoctorId').optional(),
  onStale: z.enum(['reject', 'skip']).optional(),
  items: z
    .array(
      z.object({
        id: z.string().regex(objectIdRegex, 'Invalid medication id').optional(),
        medicationName: z.string().trim().min(1, 'medicationName is required').max(200),
        rxCui: z.string().trim().min(1).max(64).optional(),
        dosage: z.string().trim().min(1, 'dosage is required').max(100),
        frequency: z.string().trim().min(1, 'frequency is required').max(100),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        active: z.boolean().optional(),
        source: z.enum(['clinic', 'patient_reported', 'reconciled']).optional(),
        sourceUpdatedAt: z.string().optional(),
        expectedVersion: z.number().int().min(0).optional(),
        interactionWarnings: z.array(z.string().max(500)).max(50).optional(),
      })
    )
    .min(1, 'At least one medication item is required')
    .max(100, 'Maximum 100 medication items per reconciliation request'),
});

export const listMedicationsQuerySchema = z.object({
  patientId: z.string().regex(objectIdRegex, 'Invalid patientId'),
});

/**
 * POST /api/v1/medications/reconcile
 * Reconciles medication records for a clinic-scoped patient while guarding
 * against duplicate inserts and stale updates.
 */
export async function reconcileMedications(req: Request, res: Response) {
  const clinicId = req.clinicId ?? req.user?.clinicId;
  const actorId = req.user?.userId;

  if (!clinicId || !actorId) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Missing clinic or actor context',
    });
  }

  const body = req.body as z.infer<typeof reconcileMedicationsBodySchema>;

  const patient = await PatientModel.findOne({
    _id: body.patientId,
    clinicId,
    isActive: true,
  }).lean();

  if (!patient) {
    return res.status(404).json({
      error: 'NotFound',
      message: 'Patient not found',
    });
  }

  try {
    const result = await medicationReconciliationService.reconcile({
      clinicId: String(clinicId),
      patientId: body.patientId,
      actorId: String(actorId),
      encounterId: body.encounterId,
      prescribingDoctorId: body.prescribingDoctorId,
      onStale: body.onStale,
      items: body.items,
    });

    return res.status(200).json({
      status: 'success',
      data: result.records,
      summary: result.summary,
    });
  } catch (err) {
    if (err instanceof MedicationConflictError) {
      return res.status(409).json({
        error: 'Conflict',
        code: err.reason,
        message: err.message,
      });
    }
    if (err instanceof MedicationValidationError) {
      return res.status(400).json({
        error: 'ValidationError',
        message: err.message,
      });
    }
    return res.status(500).json({
      error: 'InternalError',
      message: 'Unable to reconcile medications at this time',
    });
  }
}

/**
 * GET /api/v1/medications?patientId=...
 * Returns active medications for a clinic-scoped patient.
 */
export async function listMedications(req: Request, res: Response) {
  const clinicId = req.clinicId ?? req.user?.clinicId;
  if (!clinicId) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Missing clinic context',
    });
  }

  const { patientId } = req.query as z.infer<typeof listMedicationsQuerySchema>;

  const patient = await PatientModel.findOne({
    _id: patientId,
    clinicId,
    isActive: true,
  }).lean();

  if (!patient) {
    return res.status(404).json({
      error: 'NotFound',
      message: 'Patient not found',
    });
  }

  const records = await medicationReconciliationService.listPatientMedications(
    String(clinicId),
    patientId
  );

  return res.status(200).json({
    status: 'success',
    data: records,
  });
}
