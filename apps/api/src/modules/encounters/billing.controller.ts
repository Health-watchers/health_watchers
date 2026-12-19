import { Request, Response } from 'express';
import { EncounterModel } from './encounter.model';
import { extractExplicitPatientId, isValidMongoId } from './encounter-scoping';

export async function getBillingSummary(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  if (!isValidMongoId(id)) {
    res.status(400).json({ success: false, error: 'Invalid encounter ID' });
    return;
  }
  const patientScope = extractExplicitPatientId(req);
  if (!patientScope.ok) {
    res.status(patientScope.status).json(patientScope.body);
    return;
  }

  const { clinicId } = req.user!;
  const filter: Record<string, unknown> = { _id: id, clinicId, isActive: true };
  if (patientScope.patientId) filter.patientId = patientScope.patientId;

  const encounter = await EncounterModel.findOne(filter)
    .populate('patientId', 'firstName lastName fullName dateOfBirth sex gender insurance')
    .populate('attendingDoctorId', 'firstName lastName fullName npiNumber')
    .lean();

  if (!encounter) {
    res.status(404).json({
      success: false,
      error: 'Encounter not found',
    });
    return;
  }

  const patientData = (encounter.patientId as any) ?? {};
  const providerData = (encounter.attendingDoctorId as any) ?? {};

  const billingSummary = {
    patient: {
      fullName:
        patientData.fullName ??
        (`${patientData.firstName ?? ''} ${patientData.lastName ?? ''}`.trim() || undefined),
      dateOfBirth: patientData.dateOfBirth,
      gender: patientData.gender ?? patientData.sex,
      insurance: patientData.insurance,
    },
    encounter: {
      date: (encounter as any).createdAt,
      chiefComplaint: encounter.chiefComplaint,
      status: encounter.status,
    },
    provider: {
      fullName:
        providerData.fullName ??
        (`${providerData.firstName ?? ''} ${providerData.lastName ?? ''}`.trim() || undefined),
      npiNumber: providerData.npiNumber,
    },
    diagnosis: encounter.diagnosis || [],
    billing: encounter.billing || {
      cptCodes: [],
      billingStatus: 'unbilled',
      totalFee: '0.00',
    },
  };

  res.json({
    success: true,
    data: billingSummary,
  });
}

export async function generateClaim(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  if (!isValidMongoId(id)) {
    res.status(400).json({ success: false, error: 'Invalid encounter ID' });
    return;
  }
  const patientScope = extractExplicitPatientId(req);
  if (!patientScope.ok) {
    res.status(patientScope.status).json(patientScope.body);
    return;
  }

  const { clinicId } = req.user!;
  const filter: Record<string, unknown> = { _id: id, clinicId, isActive: true };
  if (patientScope.patientId) filter.patientId = patientScope.patientId;

  const encounter = await EncounterModel.findOne(filter)
    .populate('patientId')
    .populate('attendingDoctorId')
    .lean();

  if (!encounter) {
    res.status(404).json({
      success: false,
      error: 'Encounter not found',
    });
    return;
  }

  if (!encounter.billing || encounter.billing.cptCodes.length === 0) {
    res.status(400).json({
      success: false,
      error: 'No billing codes assigned to this encounter',
    });
    return;
  }

  if (!encounter.diagnosis || encounter.diagnosis.length === 0) {
    res.status(400).json({
      success: false,
      error: 'No diagnosis codes assigned to this encounter',
    });
    return;
  }

  const patientData = (encounter.patientId as any) ?? {};
  const providerData = (encounter.attendingDoctorId as any) ?? {};

  // CMS-1500 compatible claim summary
  const claim = {
    claimType: 'CMS-1500',
    patient: {
      fullName:
        patientData.fullName ??
        (`${patientData.firstName ?? ''} ${patientData.lastName ?? ''}`.trim() || undefined),
      dateOfBirth: patientData.dateOfBirth,
      gender: patientData.gender ?? patientData.sex,
      address: patientData.address,
      insurance: patientData.insurance,
    },
    provider: {
      fullName:
        providerData.fullName ??
        (`${providerData.firstName ?? ''} ${providerData.lastName ?? ''}`.trim() || undefined),
      npiNumber: providerData.npiNumber,
    },
    serviceDate: (encounter as any).createdAt,
    diagnosisCodes: encounter.diagnosis.map((d) => ({
      code: d.code,
      description: d.description,
      isPrimary: d.isPrimary,
    })),
    procedureCodes: encounter.billing.cptCodes.map((cpt) => ({
      code: cpt.code,
      description: cpt.description,
      units: cpt.units,
      fee: cpt.fee,
    })),
    totalCharges: encounter.billing.totalFee,
    billingStatus: encounter.billing.billingStatus,
  };

  res.json({
    success: true,
    data: claim,
  });
}

export async function updateBilling(req: Request, res: Response): Promise<void> {
  const { id } = req.params;
  if (!isValidMongoId(id)) {
    res.status(400).json({ success: false, error: 'Invalid encounter ID' });
    return;
  }
  const patientScope = extractExplicitPatientId(req, { includeBody: true });
  if (!patientScope.ok) {
    res.status(patientScope.status).json(patientScope.body);
    return;
  }

  const { clinicId } = req.user!;
  const { cptCodes, billingStatus, insuranceClaimId } = req.body;
  const filter: Record<string, unknown> = { _id: id, clinicId, isActive: true };
  if (patientScope.patientId) filter.patientId = patientScope.patientId;

  const encounter = await EncounterModel.findOne(filter);

  if (!encounter) {
    res.status(404).json({
      success: false,
      error: 'Encounter not found',
    });
    return;
  }

  // Calculate total fee
  let totalFee = 0;
  if (cptCodes && Array.isArray(cptCodes)) {
    for (const cpt of cptCodes) {
      const fee = parseFloat(cpt.fee) * cpt.units;
      totalFee += fee;
    }
  }

  const billingUpdate: any = {
    cptCodes: cptCodes || encounter.billing?.cptCodes || [],
    billingStatus: billingStatus || encounter.billing?.billingStatus || 'unbilled',
    totalFee: totalFee.toFixed(2),
  };

  if (insuranceClaimId) {
    billingUpdate.insuranceClaimId = insuranceClaimId;
  }

  if (billingStatus === 'billed' && !encounter.billing?.billedAt) {
    billingUpdate.billedAt = new Date();
  }

  if (billingStatus === 'paid' && !encounter.billing?.paidAt) {
    billingUpdate.paidAt = new Date();
  }

  encounter.billing = billingUpdate;
  await encounter.save();

  res.json({
    success: true,
    data: encounter.billing,
  });
}
