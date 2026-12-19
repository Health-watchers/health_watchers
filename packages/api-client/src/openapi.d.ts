/**
 * Auto-generated from apps/api/docs/openapi.json
 * Regenerate with: cd packages/api-client && npm run generate
 *
 * This file is the single source of truth for API contract types
 * consumed by the web app.
 *
 * Note: Patient, Appointment, and Encounter schemas are derived from the
 * codebase (packages/types, apps/web, apps/api models) because the current
 * OpenAPI spec at apps/api/docs/openapi.json covers only the payments module.
 * Run `npm run generate` after the full spec is published to replace this file.
 */

export interface paths {
  '/payments/intent': {
    post: {
      requestBody: {
        content: {
          'application/json': components['schemas']['CreatePaymentIntentRequest'];
        };
      };
      responses: {
        200: {
          content: {
            'application/json': { data: components['schemas']['PaymentRecord'] };
          };
        };
        default: {
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    get: {
      responses: {
        200: {
          content: {
            'application/json': { data: components['schemas']['PaymentRecord'][] };
          };
        };
      };
    };
  };
  '/payments/{intentId}/confirm': {
    post: {
      parameters: {
        path: { intentId: string };
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ConfirmPaymentRequest'];
        };
      };
      responses: {
        200: {
          content: {
            'application/json': { data: components['schemas']['PaymentRecord'] };
          };
        };
        default: {
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
  };
  '/appointments': {
    get: {
      parameters: {
        query?: {
          dateFrom?: string;
          dateTo?: string;
          doctorId?: string;
          patientId?: string;
          limit?: number;
          page?: number;
        };
      };
      responses: {
        200: {
          content: {
            'application/json': { data: components['schemas']['Appointment'][] };
          };
        };
      };
    };
    post: {
      requestBody: {
        content: {
          'application/json': components['schemas']['AppointmentDraft'];
        };
      };
      responses: {
        201: {
          content: {
            'application/json': { data: components['schemas']['Appointment'] };
          };
        };
      };
    };
  };
  '/appointments/{id}/cancel': {
    patch: {
      parameters: {
        path: { id: string };
      };
      responses: {
        200: {
          content: {
            'application/json': { data: components['schemas']['Appointment'] };
          };
        };
      };
    };
  };
  '/appointments/{id}/reschedule': {
    patch: {
      parameters: {
        path: { id: string };
      };
      requestBody: {
        content: {
          'application/json': { scheduledAt: string };
        };
      };
      responses: {
        200: {
          content: {
            'application/json': { data: components['schemas']['Appointment'] };
          };
        };
      };
    };
  };
  '/encounters': {
    get: {
      parameters: {
        query?: {
          q?: string;
          status?: string;
          diagnosisCode?: string;
          dateFrom?: string;
          dateTo?: string;
          sort?: string;
          patientId?: string;
          doctorId?: string;
          page?: number;
          limit?: number;
        };
      };
      responses: {
        200: {
          content: {
            'application/json': {
              data: components['schemas']['Encounter'][];
              meta: { total: number; page: number; limit: number };
            };
          };
        };
      };
    };
  };
  '/patients': {
    get: {
      responses: {
        200: {
          content: {
            'application/json': { data: components['schemas']['Patient'][] };
          };
        };
      };
    };
  };
  '/patients/{id}/export': {
    get: {
      parameters: {
        path: { id: string };
      };
      responses: {
        200: {
          content: {
            'application/octet-stream': unknown;
          };
        };
      };
    };
  };
}

export interface components {
  schemas: {
    Error: {
      error?: string;
      message?: string;
    };

    PaymentRecord: {
      id?: string;
      intentId?: string;
      amount?: string;
      destination?: string;
      memo?: string;
      assetCode?: string;
      status?: string;
      txHash?: string | null;
      clinicId?: string;
      createdAt?: string;
    };

    CreatePaymentIntentRequest: {
      /** @required */
      amount: string;
      /** @required */
      destination: string;
      assetCode?: string;
      patientId?: string;
      sourceAssetCode?: string;
      sourceAssetIssuer?: string;
      destinationAmount?: string;
      maxSourceAmount?: string;
      path?: string[];
      sponsorFee?: boolean;
    };

    ConfirmPaymentRequest: {
      /** @required */
      txHash: string;
    };

    /**
     * Patient as returned by the API.
     * Derived from packages/types/src/index.ts Patient interface and the
     * apps/api patients module model.
     */
    Patient: {
      _id: string;
      systemId: string;
      firstName: string;
      lastName: string;
      dateOfBirth: string;
      sex: 'M' | 'F' | 'O';
      contactNumber?: string;
      address?: string;
      /** @deprecated Use sex instead */
      gender?: string;
      /** @deprecated Use contactNumber instead */
      phone?: string;
      clinicId?: string;
      isActive?: boolean;
      riskScore?: number;
      riskLevel?: 'low' | 'medium' | 'high' | 'critical';
      createdAt?: string;
      updatedAt?: string;
    };

    /**
     * Appointment as returned by the API.
     * Derived from apps/web/src/app/appointments/AppointmentsClient.tsx.
     */
    Appointment: {
      _id: string;
      patientId: string;
      doctorId: string;
      scheduledAt: string;
      duration: number;
      type: string;
      status: 'scheduled' | 'confirmed' | 'cancelled' | 'completed' | 'no-show' | 'patient_arrived';
      chiefComplaint?: string;
      isTelemedicine?: boolean;
      videoRoomUrl?: string;
    };

    /**
     * Appointment draft (form input subset) — fields required when creating
     * a new appointment.
     */
    AppointmentDraft: {
      patientId: string;
      doctorId: string;
      scheduledAt: string;
      duration: number;
      type: string;
      isTelemedicine: boolean;
      chiefComplaint: string;
    };

    /**
     * Encounter as returned by the API.
     * Derived from apps/web/src/lib/queries/useEncounters.ts.
     */
    Encounter: {
      id: string;
      patientId: string;
      patient?: { firstName: string; lastName: string; systemId?: string };
      clinicId: string;
      attendingDoctorId: string;
      chiefComplaint: string;
      status: 'open' | 'closed' | 'follow-up' | 'cancelled' | string;
      notes?: string;
      diagnosis?: {
        code: string;
        description: string;
        isPrimary?: boolean;
      }[];
      createdAt?: string;
      updatedAt?: string;
    };
  };
}

// Convenience re-exports
export type PatientSchema = components['schemas']['Patient'];
export type AppointmentSchema = components['schemas']['Appointment'];
export type EncounterSchema = components['schemas']['Encounter'];
