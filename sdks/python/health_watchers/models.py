"""Typed dictionary models for Health Watchers API resources."""

from __future__ import annotations

from typing import Any, Dict, List, TypedDict


class Encounter(TypedDict, total=False):
    id: str
    patientId: str
    doctorId: str
    clinicId: str
    chiefComplaint: str
    symptoms: List[str]
    diagnosis: str
    icd10Codes: List[str]
    treatmentPlan: str
    vitals: Dict[str, Any]
    notes: str
    status: str
    followUpDate: str
    createdAt: str
    updatedAt: str


class LabResultValue(TypedDict, total=False):
    name: str
    value: Any
    unit: str
    referenceRange: str
    flag: str


class LabResult(TypedDict, total=False):
    id: str
    patientId: str
    encounterId: str
    clinicId: str
    orderedBy: str
    testName: str
    testCode: str
    category: str
    priority: str
    status: str
    isCritical: bool
    results: List[LabResultValue]
    interpretation: str
    notes: str
    acknowledgedAt: str
    reviewedAt: str
    createdAt: str
    updatedAt: str


class DocumentRecord(TypedDict, total=False):
    id: str
    patientId: str
    encounterId: str
    clinicId: str
    title: str
    fileName: str
    mimeType: str
    sizeBytes: int
    category: str
    tags: List[str]
    description: str
    version: int
    uploadedBy: str
    createdAt: str
    updatedAt: str


class DocumentVersion(TypedDict, total=False):
    version: int
    fileName: str
    sizeBytes: int
    uploadedBy: str
    createdAt: str


class Webhook(TypedDict, total=False):
    id: str
    clinicId: str
    url: str
    events: List[str]
    description: str
    isActive: bool
    secret: str
    createdAt: str
    updatedAt: str


class WebhookDelivery(TypedDict, total=False):
    id: str
    webhookId: str
    event: str
    statusCode: int
    success: bool
    attemptCount: int
    responseTimeMs: int
    error: str
    createdAt: str
