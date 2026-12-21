import { Document } from 'mongoose';
import { AppRole } from '../../types/express';
import { stripRestrictedFields } from '../../utils/response.transformer';

export interface LabResultResponse {
  id: string;
  patientId: string;
  encounterId?: string;
  clinicId: string;
  orderedBy: string;
  testName: string;
  testCode?: string;
  status: string;
  results?: Record<string, any>;
  notes?: string;
  attachmentUrl?: string;
  isCritical?: boolean;
  criticalReason?: string;
  criticalAcknowledgedAt?: string;
  criticalAcknowledgedBy?: string;
  reviewedAt?: string;
  reviewedBy?: string;
  reviewComment?: string;
  orderedAt: string;
  resultedAt?: string;
  createdAt: string;
  updatedAt: string;
}

function extractRefId(val: unknown): string | undefined {
  if (val === null || val === undefined) return undefined;
  if (typeof val === 'object' && '_id' in (val as Record<string, unknown>)) {
    const id = (val as Record<string, unknown>)._id;
    return id !== null && id !== undefined ? String(id) : undefined;
  }
  return String(val);
}

export function toLabResultResponse(
  doc: Document & Record<string, any>,
  role?: AppRole
): LabResultResponse {
  const response: LabResultResponse = {
    id: String(doc._id),
    patientId: extractRefId(doc.patientId) ?? '',
    encounterId: extractRefId(doc.encounterId),
    clinicId: extractRefId(doc.clinicId) ?? '',
    orderedBy: extractRefId(doc.orderedBy) ?? '',
    testName: doc.testName,
    testCode: doc.testCode,
    status: doc.status,
    results: doc.results,
    notes: doc.notes,
    attachmentUrl: doc.attachmentUrl,
    isCritical: doc.isCritical,
    criticalReason: doc.criticalReason,
    criticalAcknowledgedAt:
      doc.criticalAcknowledgedAt instanceof Date
        ? doc.criticalAcknowledgedAt.toISOString()
        : doc.criticalAcknowledgedAt,
    criticalAcknowledgedBy: extractRefId(doc.criticalAcknowledgedBy),
    reviewedAt: doc.reviewedAt instanceof Date ? doc.reviewedAt.toISOString() : doc.reviewedAt,
    reviewedBy: extractRefId(doc.reviewedBy),
    reviewComment: doc.reviewComment,
    orderedAt: doc.orderedAt instanceof Date ? doc.orderedAt.toISOString() : doc.orderedAt,
    resultedAt: doc.resultedAt instanceof Date ? doc.resultedAt.toISOString() : doc.resultedAt,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : doc.createdAt,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : doc.updatedAt,
  };

  if (role) return stripRestrictedFields(response, role) as LabResultResponse;
  return response;
}
