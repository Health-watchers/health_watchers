import { Request } from 'express';
import { Types } from 'mongoose';
import { EncounterModel } from './encounter.model';

export interface ScopeFailure {
  ok: false;
  status: number;
  body: Record<string, unknown>;
}

export interface PatientScopeResult {
  ok: true;
  patientId?: string | undefined;
}

export function isValidMongoId(value: unknown): value is string {
  return typeof value === 'string' && Types.ObjectId.isValid(value) && /^[0-9a-fA-F]{24}$/.test(value);
}

/**
 * Extracts and validates any patient identifier constraint from route params,
 * query params, request body (for mutations), or a PATIENT caller's JWT.
 *
 * Ensures nested encounter operations cannot reach another patient's data
 * when only the encounter ID would otherwise be checked.
 */
export function extractExplicitPatientId(
  req: Request,
  options: { includeBody?: boolean } = {}
): PatientScopeResult | ScopeFailure {
  const paramPatientId =
    typeof req.params.patientId === 'string' ? req.params.patientId.trim() : undefined;
  const queryPatientId =
    typeof req.query.patientId === 'string' ? req.query.patientId.trim() : undefined;
  const bodyPatientId =
    options.includeBody && typeof req.body?.patientId === 'string'
      ? req.body.patientId.trim()
      : undefined;

  const candidates = [paramPatientId, queryPatientId, bodyPatientId].filter(
    (v): v is string => v !== undefined && v.length > 0
  );

  for (const candidate of candidates) {
    if (!isValidMongoId(candidate)) {
      return {
        ok: false,
        status: 400,
        body: { error: 'ValidationError', message: 'Invalid patient ID' },
      };
    }
  }

  // All explicitly supplied patientId values must agree.
  const uniqueCandidates = new Set(candidates);
  if (uniqueCandidates.size > 1) {
    return {
      ok: false,
      status: 404,
      body: { error: 'NotFound', message: 'Encounter not found' },
    };
  }

  const explicitPatientId = candidates[0];

  // PATIENT callers are strictly scoped to their own patientId claim.
  if (req.user?.role === 'PATIENT') {
    const tokenPatientId =
      typeof req.user.patientId === 'string' ? req.user.patientId.trim() : undefined;
    if (!tokenPatientId || !isValidMongoId(tokenPatientId)) {
      return {
        ok: false,
        status: 403,
        body: { error: 'Forbidden', message: 'Missing patient context' },
      };
    }
    if (explicitPatientId && explicitPatientId !== tokenPatientId) {
      return {
        ok: false,
        status: 404,
        body: { error: 'NotFound', message: 'Encounter not found' },
      };
    }
    return { ok: true, patientId: tokenPatientId };
  }

  return { ok: true, patientId: explicitPatientId };
}

/**
 * Loads an active encounter scoped by clinicId and (whenever present in nested
 * params, query, body, or PATIENT token) patientId.
 */
export async function loadScopedEncounter(
  req: Request,
  encounterId: string | undefined,
  options: {
    select?: string | undefined;
    populate?: { path: string; select?: string } | undefined;
    includeBodyPatientId?: boolean | undefined;
  } = {}
): Promise<
  | {
      ok: true;
      encounter: NonNullable<Awaited<ReturnType<typeof EncounterModel.findOne>>>;
      clinicId: string;
      patientId?: string | undefined;
    }
  | ScopeFailure
> {
  if (!isValidMongoId(encounterId)) {
    return {
      ok: false,
      status: 400,
      body: { error: 'ValidationError', message: 'Invalid encounter ID' },
    };
  }

  const clinicId = req.clinicId ?? (typeof req.user?.clinicId === 'string' ? req.user.clinicId : undefined);
  if (!clinicId) {
    return {
      ok: false,
      status: 403,
      body: { error: 'Forbidden', message: 'Missing clinic scope' },
    };
  }

  const patientScope = extractExplicitPatientId(req, {
    includeBody: options.includeBodyPatientId ?? false,
  });
  if (!patientScope.ok) {
    return patientScope;
  }

  const filter: Record<string, unknown> = {
    _id: encounterId,
    clinicId,
    isActive: true,
  };
  if (patientScope.patientId) {
    filter.patientId = patientScope.patientId;
  }

  let query = EncounterModel.findOne(filter);
  if (options.select) {
    query = query.select(options.select);
  }
  if (options.populate) {
    query = query.populate(options.populate.path, options.populate.select);
  }

  const encounter = await query;
  if (!encounter) {
    return {
      ok: false,
      status: 404,
      body: { error: 'NotFound', message: 'Encounter not found' },
    };
  }

  return {
    ok: true,
    encounter,
    clinicId: String(clinicId),
    patientId: patientScope.patientId,
  };
}
