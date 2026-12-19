import { lazyLoader, type LazyLoadOptions, type LazyLoadField } from '../../utils/lazy-loader';
import { UserModel } from '../auth/models/user.model';
import { PatientModel } from '../patients/models/patient.model';
import { ClinicModel } from '../clinics/clinic.model';
import { AppointmentModel } from '../appointments/appointment.model';
import { EncounterTemplateModel } from './encounter-template.model';

const LAZY_LOAD_FIELDS: LazyLoadField[] = [
  {
    path: 'attendingDoctorId',
    model: 'User',
    select: 'name email specialization',
  },
  {
    path: 'patientId',
    model: 'Patient',
    select: 'firstName lastName email dateOfBirth',
  },
  {
    path: 'clinicId',
    model: 'Clinic',
    select: 'name address phone',
  },
  {
    path: 'appointmentId',
    model: 'Appointment',
    select: 'status scheduledAt',
  },
  {
    path: 'encounteredBy',
    model: 'User',
    select: 'name email role',
  },
  {
    path: 'templateVersionId',
    model: 'EncounterTemplate',
    select: 'name version',
  },
  {
    path: 'prescriptions.prescribedBy',
    model: 'User',
    select: 'name email specialization',
  },
  {
    path: 'coSignedBy',
    model: 'User',
    select: 'name email',
  },
  {
    path: 'followUpEncounterId',
    model: 'Encounter',
    select: 'chiefComplaint status',
  },
  {
    path: 'attachments.uploadedBy',
    model: 'User',
    select: 'name email',
  },
];

export class EncounterLazyLoadService {
  constructor() {
    lazyLoader.registerLazyFields('Encounter', LAZY_LOAD_FIELDS);
  }

  getBaseProjection(options?: LazyLoadOptions) {
    return lazyLoader.getBaseProjection('Encounter', options);
  }

  getLazyFields() {
    return LAZY_LOAD_FIELDS;
  }

  async loadAttendingDoctor(_encounterId: string, docId: string, clinicId?: string) {
    const filter: Record<string, unknown> = { _id: docId };
    if (clinicId) filter.clinicId = clinicId;
    return await UserModel.findOne(filter).select('name email specialization').lean();
  }

  async loadPatient(_encounterId: string, patientId: string, clinicId?: string) {
    const filter: Record<string, unknown> = { _id: patientId, isActive: true };
    if (clinicId) filter.clinicId = clinicId;
    return await PatientModel.findOne(filter)
      .select('firstName lastName email dateOfBirth')
      .lean();
  }

  async loadClinic(_encounterId: string, clinicId: string) {
    return await ClinicModel.findById(clinicId).select('name address phone').lean();
  }

  async loadAppointment(_encounterId: string, appointmentId: string, clinicId?: string) {
    const filter: Record<string, unknown> = { _id: appointmentId };
    if (clinicId) filter.clinicId = clinicId;
    return await AppointmentModel.findOne(filter).select('status scheduledAt').lean();
  }

  async loadEncounteredBy(_encounterId: string, userId: string, clinicId?: string) {
    const filter: Record<string, unknown> = { _id: userId };
    if (clinicId) filter.clinicId = clinicId;
    return await UserModel.findOne(filter).select('name email role').lean();
  }

  async loadTemplateVersion(_encounterId: string, templateId: string) {
    return await EncounterTemplateModel.findById(templateId).select('name version').lean();
  }

  async loadFollowUpEncounter(_encounterId: string, followUpId: string, clinicId?: string) {
    const { EncounterModel } = await import('./encounter.model');
    const filter: Record<string, unknown> = { _id: followUpId, isActive: true };
    if (clinicId) filter.clinicId = clinicId;
    return await EncounterModel.findOne(filter).select('chiefComplaint status').lean();
  }

  async loadPrescribingDoctors(_encounterId: string, doctorIds: string[], clinicId?: string) {
    const filter: Record<string, unknown> = { _id: { $in: doctorIds } };
    if (clinicId) filter.clinicId = clinicId;
    return await UserModel.find(filter).select('name email specialization').lean();
  }

  async loadAttachmentUploaders(_encounterId: string, uploaderIds: string[], clinicId?: string) {
    const filter: Record<string, unknown> = { _id: { $in: uploaderIds } };
    if (clinicId) filter.clinicId = clinicId;
    return await UserModel.find(filter).select('name email').lean();
  }
}

export const encounterLazyLoadService = new EncounterLazyLoadService();
