import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { MedicationHistoryModel } from './medication-history.model';

/**
 * GET /api/v1/portal/medications
 * Returns all prescriptions for the authenticated patient.
 * Query params: active (bool), startDate, endDate, doctorId
 */
export async function getMyMedications(req: Request, res: Response) {
  const { patientId } = req.user!;
  const { active, startDate, endDate, doctorId, limit = 100 } = req.query;

  const filter: Record<string, unknown> = { patientId };

  if (active !== undefined) {
    filter.active = active === 'true';
  }
  if (doctorId !== undefined) {
    if (typeof doctorId !== 'string' || !Types.ObjectId.isValid(doctorId)) {
      return res.status(400).json({ success: false, message: 'Invalid doctorId parameter' });
    }
    filter.prescribingDoctorId = doctorId;
  }
  if (startDate || endDate) {
    const range: Record<string, Date> = {};
    if (startDate) {
      const parsedStart = new Date(startDate as string);
      if (Number.isNaN(parsedStart.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid startDate parameter' });
      }
      range.$gte = parsedStart;
    }
    if (endDate) {
      const parsedEnd = new Date(endDate as string);
      if (Number.isNaN(parsedEnd.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid endDate parameter' });
      }
      range.$lte = parsedEnd;
    }
    filter.startDate = range;
  }

  const parsedLimit = Math.min(500, Math.max(1, Number(limit) || 100));

  const medications = await MedicationHistoryModel.find(filter)
    .sort({ startDate: -1 })
    .limit(parsedLimit)
    .populate('prescribingDoctorId', 'name specialty');

  return res.json({ success: true, data: medications });
}

/**
 * GET /api/v1/portal/medications/:prescriptionId/refill-history
 */
export async function getRefillHistory(req: Request, res: Response) {
  const { patientId } = req.user!;
  const { prescriptionId } = req.params;

  if (!prescriptionId || !Types.ObjectId.isValid(prescriptionId)) {
    return res.status(400).json({ success: false, message: 'Invalid prescription ID' });
  }

  const medication = await MedicationHistoryModel.findOne({
    _id: prescriptionId,
    patientId, // ensures patient can only access own records
  });

  if (!medication) {
    return res.status(404).json({ success: false, message: 'Prescription not found' });
  }

  return res.json({
    success: true,
    data: {
      medicationName: medication.medicationName,
      refillHistory: medication.refillHistory,
      totalRefills: medication.refillHistory.length,
    },
  });
}
