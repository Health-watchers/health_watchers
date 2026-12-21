// AUTO-GENERATED from apps/api/docs/openapi.json by sdks/scripts/generate-sdk-manifest.mjs
// Do not edit by hand — re-run `node sdks/scripts/generate-sdk-manifest.mjs` after OpenAPI updates.

export interface OpenApiOperationDescriptor {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly summary: string;
}

export const OPENAPI_SDK_RESOURCES = {
  patients: [
    { method: 'POST', path: '/patients', summary: 'Create a patient' },
    { method: 'GET', path: '/patients', summary: 'List patients' },
    { method: 'GET', path: '/patients/{id}', summary: 'Get patient by ID' },
  ],
  appointments: [
    { method: 'POST', path: '/appointments', summary: 'Create an appointment' },
    { method: 'GET', path: '/appointments', summary: 'List appointments' },
    { method: 'GET', path: '/appointments/{id}', summary: 'Get appointment by ID' },
  ],
  payments: [
    { method: 'POST', path: '/payments/intent', summary: 'Create payment intent' },
    { method: 'PATCH', path: '/payments/{intentId}/confirm', summary: 'Confirm payment intent' },
  ],
  encounters: [
    { method: 'POST', path: '/encounters', summary: 'Create an encounter' },
    { method: 'GET', path: '/encounters', summary: 'List encounters' },
    { method: 'GET', path: '/encounters/{id}', summary: 'Get encounter by ID' },
    { method: 'GET', path: '/encounters/patient/{patientId}', summary: 'List encounters by patient' },
    { method: 'PATCH', path: '/encounters/{id}', summary: 'Update an encounter' },
    { method: 'DELETE', path: '/encounters/{id}', summary: 'Delete an encounter' },
  ],
  labResults: [
    { method: 'POST', path: '/lab-results', summary: 'Create a lab result order' },
    { method: 'GET', path: '/lab-results', summary: 'List lab results' },
    { method: 'GET', path: '/lab-results/critical', summary: 'List critical lab results' },
    { method: 'GET', path: '/lab-results/{id}', summary: 'Get lab result by ID' },
    { method: 'PUT', path: '/lab-results/{id}/results', summary: 'Submit lab result values' },
    { method: 'POST', path: '/lab-results/{id}/acknowledge', summary: 'Acknowledge critical lab result' },
    { method: 'POST', path: '/lab-results/{id}/review', summary: 'Review lab result' },
  ],
  documents: [
    { method: 'GET', path: '/documents', summary: 'List documents' },
    { method: 'GET', path: '/documents/{id}', summary: 'Get document metadata' },
    { method: 'GET', path: '/documents/{id}/download', summary: 'Get document download info' },
    { method: 'GET', path: '/documents/{id}/versions', summary: 'List document versions' },
    { method: 'PATCH', path: '/documents/{id}', summary: 'Update document metadata' },
    { method: 'DELETE', path: '/documents/{id}', summary: 'Delete document' },
  ],
  webhooks: [
    { method: 'POST', path: '/webhooks', summary: 'Create webhook subscription' },
    { method: 'GET', path: '/webhooks', summary: 'List webhook subscriptions' },
    { method: 'GET', path: '/webhooks/events', summary: 'List available webhook events' },
    { method: 'GET', path: '/webhooks/{id}', summary: 'Get webhook subscription' },
    { method: 'PATCH', path: '/webhooks/{id}', summary: 'Update webhook subscription' },
    { method: 'DELETE', path: '/webhooks/{id}', summary: 'Delete webhook subscription' },
    { method: 'GET', path: '/webhooks/{id}/deliveries', summary: 'List webhook deliveries' },
  ],
} as const;

export type OpenApiSdkResourceName = keyof typeof OPENAPI_SDK_RESOURCES;
