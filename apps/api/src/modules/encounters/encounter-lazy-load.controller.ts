import { Request, Response } from 'express';
import { z } from 'zod';
import { encounterLazyLoadService } from './encounter-lazy-load.service';
import { loadScopedEncounter } from './encounter-scoping';
import { asyncHandler } from '../../utils/asyncHandler';

const ALLOWED_RELATIONS = [
  'attendingDoctor',
  'patient',
  'clinic',
  'appointment',
  'encounteredBy',
  'templateVersion',
  'followUpEncounter',
  'prescribingDoctors',
  'attachmentUploaders',
] as const;

const relationEnum = z.enum(ALLOWED_RELATIONS);

const getEncounterRelationSchema = z.object({
  encounterId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid encounter ID'),
  relation: relationEnum,
});

export const getEncounterRelation = asyncHandler(async (req: Request, res: Response) => {
  const parsed = getEncounterRelationSchema.safeParse({
    encounterId: req.params.encounterId,
    relation: req.params.relation,
  });

  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid encounter relation parameters' });
  }

  const { encounterId, relation } = parsed.data;

  const scoped = await loadScopedEncounter(req, encounterId, {
    select: `${relation} ${relation}Id clinicId patientId prescriptions.prescribedBy attachments.uploadedBy`,
  });

  if (!scoped.ok) {
    return res.status(scoped.status).json(scoped.body);
  }

  const { encounter, clinicId } = scoped;
  let result;

  switch (relation) {
    case 'attendingDoctor':
      result = await encounterLazyLoadService.loadAttendingDoctor(
        encounterId,
        String(encounter.attendingDoctorId),
        clinicId
      );
      break;

    case 'patient':
      result = await encounterLazyLoadService.loadPatient(
        encounterId,
        String(encounter.patientId),
        clinicId
      );
      break;

    case 'clinic':
      result = await encounterLazyLoadService.loadClinic(encounterId, clinicId);
      break;

    case 'appointment':
      if (encounter.appointmentId) {
        result = await encounterLazyLoadService.loadAppointment(
          encounterId,
          String(encounter.appointmentId),
          clinicId
        );
      }
      break;

    case 'encounteredBy':
      if (encounter.encounteredBy) {
        result = await encounterLazyLoadService.loadEncounteredBy(
          encounterId,
          String(encounter.encounteredBy),
          clinicId
        );
      }
      break;

    case 'templateVersion':
      if (encounter.templateVersionId) {
        result = await encounterLazyLoadService.loadTemplateVersion(
          encounterId,
          String(encounter.templateVersionId)
        );
      }
      break;

    case 'followUpEncounter':
      if (encounter.followUpEncounterId) {
        result = await encounterLazyLoadService.loadFollowUpEncounter(
          encounterId,
          String(encounter.followUpEncounterId),
          clinicId
        );
      }
      break;

    case 'prescribingDoctors':
      if (encounter.prescriptions && encounter.prescriptions.length > 0) {
        const doctorIds = encounter.prescriptions.map((p) => String(p.prescribedBy));
        result = await encounterLazyLoadService.loadPrescribingDoctors(
          encounterId,
          [...new Set(doctorIds)],
          clinicId
        );
      }
      break;

    case 'attachmentUploaders':
      if (encounter.attachments && encounter.attachments.length > 0) {
        const uploaderIds = encounter.attachments.map((a) => String(a.uploadedBy));
        result = await encounterLazyLoadService.loadAttachmentUploaders(
          encounterId,
          [...new Set(uploaderIds)],
          clinicId
        );
      }
      break;

    default:
      return res.status(400).json({ error: 'Invalid relation' });
  }

  return res.status(200).json({
    relation,
    data: result || null,
    loadedAt: new Date(),
  });
});

export const getMultipleEncounterRelations = asyncHandler(async (req: Request, res: Response) => {
  const encounterId = req.params.encounterId;
  const rawRelations =
    typeof req.query.relations === 'string'
      ? req.query.relations
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean)
      : [];

  const validRelations = rawRelations.filter((r): r is (typeof ALLOWED_RELATIONS)[number] =>
    (ALLOWED_RELATIONS as readonly string[]).includes(r)
  );

  if (validRelations.length !== rawRelations.length) {
    return res.status(400).json({ error: 'Invalid relation requested' });
  }

  const scoped = await loadScopedEncounter(req, encounterId);
  if (!scoped.ok) {
    return res.status(scoped.status).json(scoped.body);
  }

  const { encounter, clinicId } = scoped;
  const results: Record<string, unknown> = {};

  for (const relation of validRelations) {
    try {
      switch (relation) {
        case 'attendingDoctor':
          results.attendingDoctor = await encounterLazyLoadService.loadAttendingDoctor(
            encounterId!,
            String(encounter.attendingDoctorId),
            clinicId
          );
          break;
        case 'patient':
          results.patient = await encounterLazyLoadService.loadPatient(
            encounterId!,
            String(encounter.patientId),
            clinicId
          );
          break;
        case 'clinic':
          results.clinic = await encounterLazyLoadService.loadClinic(encounterId!, clinicId);
          break;
        case 'appointment':
          if (encounter.appointmentId) {
            results.appointment = await encounterLazyLoadService.loadAppointment(
              encounterId!,
              String(encounter.appointmentId),
              clinicId
            );
          }
          break;
      }
    } catch {
      results[relation] = { error: 'Failed to load relation' };
    }
  }

  return res.status(200).json({
    encounterId,
    relations: results,
    loadedAt: new Date(),
  });
});
