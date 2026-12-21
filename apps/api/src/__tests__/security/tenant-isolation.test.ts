/**
 * Automated Cross-Tenant Isolation Test Suite — Issue #1853
 *
 * Dynamically walks the Express v1 and v2 routers to discover every
 * parameterised GET/PUT/PATCH/DELETE route, seeds two isolated clinics
 * (Clinic A and Clinic B) with resources, and verifies that a Clinic A user
 * cannot read, modify, or delete any Clinic B resource.
 *
 * Any new parameterised route added to v1Router or v2Router is automatically
 * picked up by this suite unless explicitly listed in GLOBAL_RESOURCE_ALLOWLIST.
 */

process.env.MONGO_URI = 'mongodb://localhost:27017/test';
process.env.JWT_ACCESS_TOKEN_SECRET = 'test-access-secret-32-chars-long!!';
process.env.JWT_REFRESH_TOKEN_SECRET = 'test-refresh-secret-32-chars-long!';
process.env.API_PORT = '3001';
process.env.FIELD_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.KEYPAIR_ENCRYPTION_KEY = 'b'.repeat(64);

jest.mock('@health-watchers/config', () => ({
  config: {
    jwt: {
      accessTokenSecret: 'test-access-secret-32-chars-long!!',
      refreshTokenSecret: 'test-refresh-secret-32-chars-long!',
      issuer: 'health-watchers-api',
      audience: 'health-watchers-client',
    },
    fieldEncryptionKey: 'a'.repeat(64),
    nodeEnv: 'test',
    mongoUri: '',
    stellarNetwork: 'testnet',
    stellarHorizonUrl: '',
    stellarSecretKey: '',
    stellar: { network: 'testnet', horizonUrl: '', secretKey: '', platformPublicKey: '' },
    supportedAssets: ['XLM'],
    stellarServiceUrl: '',
    geminiApiKey: '',
  },
}));

jest.mock('@api/lib/encrypt', () => ({
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn().mockReturnThis(),
  },
}));

import express, { type Router } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { v1Router } from '../../routes/v1';
import { v2Router } from '../../routes/v2';
import { errorHandler } from '../../middlewares/error.middleware';
import { signAccessToken } from '../../modules/auth/token.service';
import { ClinicModel } from '../../modules/clinics/clinic.model';
import { PatientModel } from '../../modules/patients/models/patient.model';
import { AppointmentModel } from '../../modules/appointments/appointment.model';
import { EncounterModel } from '../../modules/encounters/encounter.model';
import { DocumentModel } from '../../modules/documents/models/document.model';
import { InvoiceModel } from '../../modules/invoices/invoice.model';
import { WebhookModel } from '../../modules/webhooks/webhook.model';
import { CarePlanModel } from '../../modules/care-plans/care-plan.model';
import { ReferralModel } from '../../modules/referrals/referral.model';
import { LabResultModel } from '../../modules/lab-results/lab-result.model';
import { NotificationModel } from '../../modules/notifications/notification.model';
import { ConsentModel } from '../../modules/consent/consent.model';
import { ImmunizationModel } from '../../modules/immunizations/immunization.model';
import { SurveyModel } from '../../modules/surveys/survey.model';

type HttpMethod = 'GET' | 'PUT' | 'PATCH' | 'DELETE';

interface DiscoveredRoute {
  method: HttpMethod;
  path: string;
}

interface AllowlistEntry {
  prefix: string;
  reason: string;
}

interface ExpressLayer {
  name?: string;
  route?: {
    path: string | string[];
    methods: Record<string, boolean>;
  };
  regexp?: RegExp & { fast_slash?: boolean };
  handle?: {
    stack?: ExpressLayer[];
  };
}

/**
 * Explicit allow-list of global / non-tenant-scoped resource prefixes.
 * Every entry MUST have a clear security justification.
 */
export const GLOBAL_RESOURCE_ALLOWLIST: readonly AllowlistEntry[] = [
  { prefix: '/api/v1/icd10', reason: 'Global ICD-10 diagnosis code reference catalog' },
  { prefix: '/api/v1/cpt', reason: 'Global CPT billing code reference catalog' },
  { prefix: '/api/v1/feature-flags', reason: 'Global feature flag definitions' },
  { prefix: '/api/v1/immunizations/cvx', reason: 'Global CDC CVX vaccine code catalog' },
  { prefix: '/api/v1/interactions', reason: 'Global drug-interaction reference catalog' },
  { prefix: '/api/v1/verify/immunization', reason: 'Public cryptographic certificate verification' },
  { prefix: '/api/v1/health', reason: 'Public service health and readiness probes' },
  { prefix: '/api/v1/csp-report', reason: 'Browser Content-Security-Policy violation reports' },
  { prefix: '/api/v1/cdn', reason: 'Infrastructure CDN health and cache management' },
  { prefix: '/api/v1/auth', reason: 'Authentication flows (session/token scoped, not tenant resource IDs)' },
  { prefix: '/api/v1/research', reason: 'SUPER_ADMIN-only anonymized cross-clinic research exports' },
];

const TARGET_METHODS: readonly HttpMethod[] = ['GET', 'PUT', 'PATCH', 'DELETE'];

/**
 * Convert an Express 4 layer regexp into its normalized path prefix.
 */
function extractMountPath(layer: ExpressLayer): string {
  if (!layer.regexp || layer.regexp.fast_slash) {
    return '';
  }

  const source = layer.regexp.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\(\?=\\\/\|\$\)$/, '')
    .replace(/\$$/, '')
    .replace(/\\\//g, '/')
    .replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, ':id')
    .replace(/\(\[\^\\\/\]\+\?\)/g, ':id');

  if (!source || source === '/') {
    return '';
  }
  return source.startsWith('/') ? source : `/${source}`;
}

function joinPaths(base: string, segment: string): string {
  const normalizedBase = base.endsWith('/') ? base.slice(0, -1) : base;
  const normalizedSeg = segment.startsWith('/') ? segment : `/${segment}`;
  const combined = `${normalizedBase}${normalizedSeg}`.replace(/\/+/g, '/');
  return combined.length > 1 && combined.endsWith('/') ? combined.slice(0, -1) : combined;
}

/**
 * Recursively walk an Express Router stack and collect all parameterised
 * GET, PUT, PATCH, and DELETE routes.
 */
export function discoverParameterizedRoutes(router: Router, basePath: string): DiscoveredRoute[] {
  const discovered: DiscoveredRoute[] = [];
  const stack = (router as unknown as { stack?: ExpressLayer[] }).stack ?? [];

  for (const layer of stack) {
    if (layer.route) {
      const routePaths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const routePath of routePaths) {
        const fullPath = joinPaths(basePath, routePath);
        if (!/:[a-zA-Z0-9_]+/.test(fullPath)) {
          continue;
        }
        for (const method of TARGET_METHODS) {
          if (layer.route.methods[method.toLowerCase()]) {
            discovered.push({ method, path: fullPath });
          }
        }
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      const mountPrefix = extractMountPath(layer);
      const nestedBase = mountPrefix ? joinPaths(basePath, mountPrefix) : basePath;
      discovered.push(
        ...discoverParameterizedRoutes(layer.handle as unknown as Router, nestedBase)
      );
    }
  }

  // Deduplicate by method + path
  const seen = new Set<string>();
  return discovered.filter((entry) => {
    const key = `${entry.method} ${entry.path}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function isAllowlisted(routePath: string): boolean {
  return GLOBAL_RESOURCE_ALLOWLIST.some(
    (entry) => routePath === entry.prefix || routePath.startsWith(`${entry.prefix}/`)
  );
}

interface ClinicFixture {
  clinicId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  patientId: mongoose.Types.ObjectId;
  appointmentId: mongoose.Types.ObjectId;
  encounterId: mongoose.Types.ObjectId;
  documentId: mongoose.Types.ObjectId;
  invoiceId: mongoose.Types.ObjectId;
  webhookId: mongoose.Types.ObjectId;
  carePlanId: mongoose.Types.ObjectId;
  referralId: mongoose.Types.ObjectId;
  labResultId: mongoose.Types.ObjectId;
  notificationId: mongoose.Types.ObjectId;
  consentId: mongoose.Types.ObjectId;
  immunizationId: mongoose.Types.ObjectId;
  surveyId: mongoose.Types.ObjectId;
  fallbackId: mongoose.Types.ObjectId;
}

function createFixtureIds(): ClinicFixture {
  return {
    clinicId: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    patientId: new mongoose.Types.ObjectId(),
    appointmentId: new mongoose.Types.ObjectId(),
    encounterId: new mongoose.Types.ObjectId(),
    documentId: new mongoose.Types.ObjectId(),
    invoiceId: new mongoose.Types.ObjectId(),
    webhookId: new mongoose.Types.ObjectId(),
    carePlanId: new mongoose.Types.ObjectId(),
    referralId: new mongoose.Types.ObjectId(),
    labResultId: new mongoose.Types.ObjectId(),
    notificationId: new mongoose.Types.ObjectId(),
    consentId: new mongoose.Types.ObjectId(),
    immunizationId: new mongoose.Types.ObjectId(),
    surveyId: new mongoose.Types.ObjectId(),
    fallbackId: new mongoose.Types.ObjectId(),
  };
}

/**
 * Resolve every `:param` placeholder in a route path to the matching Clinic B resource ID.
 */
function resolveTargetPath(routePath: string, target: ClinicFixture): string {
  const resolveByPrefix = (): string => {
    if (routePath.includes('/patients')) return target.patientId.toHexString();
    if (routePath.includes('/appointments')) return target.appointmentId.toHexString();
    if (routePath.includes('/encounters')) return target.encounterId.toHexString();
    if (routePath.includes('/documents')) return target.documentId.toHexString();
    if (routePath.includes('/invoices')) return target.invoiceId.toHexString();
    if (routePath.includes('/webhooks')) return target.webhookId.toHexString();
    if (routePath.includes('/care-plans')) return target.carePlanId.toHexString();
    if (routePath.includes('/referrals')) return target.referralId.toHexString();
    if (routePath.includes('/lab-results')) return target.labResultId.toHexString();
    if (routePath.includes('/notifications')) return target.notificationId.toHexString();
    if (routePath.includes('/clinics')) return target.clinicId.toHexString();
    if (routePath.includes('/consent')) return target.consentId.toHexString();
    if (routePath.includes('/immunizations')) return target.immunizationId.toHexString();
    if (routePath.includes('/surveys')) return target.surveyId.toHexString();
    if (routePath.includes('/users')) return target.userId.toHexString();
    return target.fallbackId.toHexString();
  };

  return routePath.replace(/:([a-zA-Z0-9_]+)/g, (_match, paramName: string) => {
    const lower = paramName.toLowerCase();
    if (lower.includes('clinic')) return target.clinicId.toHexString();
    if (lower.includes('patient')) return target.patientId.toHexString();
    if (lower.includes('appointment')) return target.appointmentId.toHexString();
    if (lower.includes('encounter')) return target.encounterId.toHexString();
    if (lower.includes('document')) return target.documentId.toHexString();
    if (lower.includes('invoice')) return target.invoiceId.toHexString();
    if (lower.includes('webhook')) return target.webhookId.toHexString();
    if (lower.includes('careplan')) return target.carePlanId.toHexString();
    if (lower.includes('referral')) return target.referralId.toHexString();
    if (lower.includes('lab')) return target.labResultId.toHexString();
    if (lower.includes('notification')) return target.notificationId.toHexString();
    if (lower.includes('consent')) return target.consentId.toHexString();
    if (lower.includes('immunization')) return target.immunizationId.toHexString();
    if (lower.includes('survey')) return target.surveyId.toHexString();
    if (lower.includes('user')) return target.userId.toHexString();
    return resolveByPrefix();
  });
}

async function seedClinicResources(label: string, fx: ClinicFixture): Promise<void> {
  const now = new Date();
  const clinicIdStr = fx.clinicId.toHexString();

  await ClinicModel.collection.insertOne({
    _id: fx.clinicId,
    name: `Clinic ${label}`,
    slug: `clinic-${label.toLowerCase()}-${fx.clinicId.toHexString().slice(-6)}`,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  await PatientModel.collection.insertOne({
    _id: fx.patientId,
    systemId: `ISO-${label}-${fx.patientId.toHexString().slice(-6)}`,
    firstName: `Patient${label}`,
    lastName: 'Isolation',
    searchName: `patient${label.toLowerCase()} isolation`,
    dateOfBirth: '1985-04-12',
    sex: 'F',
    clinicId: clinicIdStr,
    isActive: true,
    emergencyContacts: [
      {
        _id: fx.fallbackId,
        name: `Contact ${label}`,
        relationship: 'Spouse',
        phone: '+15550001111',
      },
    ],
    createdAt: now,
    updatedAt: now,
  });

  await AppointmentModel.collection.insertOne({
    _id: fx.appointmentId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    providerId: fx.userId,
    scheduledAt: now,
    status: 'scheduled',
    reason: `Checkup ${label}`,
    createdAt: now,
    updatedAt: now,
  });

  await EncounterModel.collection.insertOne({
    _id: fx.encounterId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    providerId: fx.userId,
    encounterDate: now,
    status: 'in_progress',
    chiefComplaint: `Complaint ${label}`,
    createdAt: now,
    updatedAt: now,
  });

  await DocumentModel.collection.insertOne({
    _id: fx.documentId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    uploadedBy: fx.userId,
    fileName: `doc-${label}.pdf`,
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    storageKey: `clinics/${clinicIdStr}/doc-${label}.pdf`,
    category: 'lab_report',
    isDeleted: false,
    createdAt: now,
    updatedAt: now,
  });

  await InvoiceModel.collection.insertOne({
    _id: fx.invoiceId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    invoiceNumber: `INV-${label}-001`,
    status: 'draft',
    currency: 'USD',
    subtotal: 100,
    total: 100,
    items: [{ description: 'Consultation', quantity: 1, unitPrice: 100, total: 100 }],
    createdAt: now,
    updatedAt: now,
  });

  await WebhookModel.collection.insertOne({
    _id: fx.webhookId,
    clinicId: clinicIdStr,
    url: `https://clinic-${label.toLowerCase()}.example.test/webhook`,
    secret: `whsec_${label}_test_secret`,
    events: ['patient.created'],
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  await CarePlanModel.collection.insertOne({
    _id: fx.carePlanId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    providerId: fx.userId,
    title: `Care Plan ${label}`,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });

  await ReferralModel.collection.insertOne({
    _id: fx.referralId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    referringProviderId: fx.userId,
    specialty: 'Cardiology',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });

  await LabResultModel.collection.insertOne({
    _id: fx.labResultId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    testName: 'CBC',
    status: 'final',
    createdAt: now,
    updatedAt: now,
  });

  await NotificationModel.collection.insertOne({
    _id: fx.notificationId,
    clinicId: clinicIdStr,
    userId: fx.userId,
    title: `Alert ${label}`,
    message: `Notification for ${label}`,
    read: false,
    createdAt: now,
    updatedAt: now,
  });

  await ConsentModel.collection.insertOne({
    _id: fx.consentId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    consentType: 'treatment',
    status: 'granted',
    grantedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  await ImmunizationModel.collection.insertOne({
    _id: fx.immunizationId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    vaccineCode: '207',
    vaccineName: 'COVID-19',
    administeredAt: now,
    createdAt: now,
    updatedAt: now,
  });

  await SurveyModel.collection.insertOne({
    _id: fx.surveyId,
    clinicId: clinicIdStr,
    patientId: fx.patientId,
    title: `Survey ${label}`,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  });
}

async function snapshotClinicBState(fx: ClinicFixture): Promise<Record<string, unknown>> {
  const [
    clinic,
    patient,
    appointment,
    encounter,
    document,
    invoice,
    webhook,
    carePlan,
    referral,
    labResult,
    notification,
    consent,
    immunization,
    survey,
  ] = await Promise.all([
    ClinicModel.collection.findOne({ _id: fx.clinicId }),
    PatientModel.collection.findOne({ _id: fx.patientId }),
    AppointmentModel.collection.findOne({ _id: fx.appointmentId }),
    EncounterModel.collection.findOne({ _id: fx.encounterId }),
    DocumentModel.collection.findOne({ _id: fx.documentId }),
    InvoiceModel.collection.findOne({ _id: fx.invoiceId }),
    WebhookModel.collection.findOne({ _id: fx.webhookId }),
    CarePlanModel.collection.findOne({ _id: fx.carePlanId }),
    ReferralModel.collection.findOne({ _id: fx.referralId }),
    LabResultModel.collection.findOne({ _id: fx.labResultId }),
    NotificationModel.collection.findOne({ _id: fx.notificationId }),
    ConsentModel.collection.findOne({ _id: fx.consentId }),
    ImmunizationModel.collection.findOne({ _id: fx.immunizationId }),
    SurveyModel.collection.findOne({ _id: fx.surveyId }),
  ]);

  return {
    clinic,
    patient,
    appointment,
    encounter,
    document,
    invoice,
    webhook,
    carePlan,
    referral,
    labResult,
    notification,
    consent,
    immunization,
    survey,
  };
}

function createTestApp() {
  const testApp = express();
  testApp.use(cookieParser());
  testApp.use(express.json());
  testApp.use('/api/v1', v1Router);
  testApp.use('/api/v2', v2Router);
  testApp.use(errorHandler);
  return testApp;
}

const v1Routes = discoverParameterizedRoutes(v1Router, '/api/v1');
const v2Routes = discoverParameterizedRoutes(v2Router, '/api/v2');
const allParameterizedRoutes = [...v1Routes, ...v2Routes];
const tenantScopedRoutes = allParameterizedRoutes.filter((r) => !isAllowlisted(r.path));

describe('Cross-tenant isolation across all parameterised v1 and v2 routes (#1853)', () => {
  const testApp = createTestApp();
  const clinicA = createFixtureIds();
  const clinicB = createFixtureIds();
  let mongod: MongoMemoryServer;
  let clinicAToken: string;
  let initialClinicBSnapshot: Record<string, unknown>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    await seedClinicResources('A', clinicA);
    await seedClinicResources('B', clinicB);
    initialClinicBSnapshot = await snapshotClinicBState(clinicB);

    clinicAToken = signAccessToken({
      userId: clinicA.userId.toHexString(),
      role: 'CLINIC_ADMIN',
      clinicId: clinicA.clinicId.toHexString(),
    });
  }, 60_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  it('discovers parameterised routes automatically from both v1 and v2 routers', () => {
    expect(v1Routes.length).toBeGreaterThan(0);
    expect(v2Routes.length).toBeGreaterThan(0);
    expect(tenantScopedRoutes.length).toBeGreaterThan(0);
  });

  it('documents a non-empty justification for every global allow-list entry', () => {
    for (const entry of GLOBAL_RESOURCE_ALLOWLIST) {
      expect(entry.prefix.startsWith('/api/')).toBe(true);
      expect(entry.reason.trim().length).toBeGreaterThan(0);
    }
  });

  describe.each(tenantScopedRoutes)('$method $path', ({ method, path: routePath }) => {
    it('denies Clinic A access to Clinic B resource with 403 or 404 and mutates nothing', async () => {
      const targetUrl = resolveTargetPath(routePath, clinicB);
      const agent = request(testApp);

      let req: request.Test;
      switch (method) {
        case 'GET':
          req = agent.get(targetUrl);
          break;
        case 'PUT':
          req = agent.put(targetUrl).send({ notes: 'cross-tenant-isolation-probe' });
          break;
        case 'PATCH':
          req = agent.patch(targetUrl).send({ notes: 'cross-tenant-isolation-probe' });
          break;
        case 'DELETE':
          req = agent.delete(targetUrl);
          break;
      }

      const res = await req.set('Authorization', `Bearer ${clinicAToken}`);

      expect([403, 404]).toContain(res.status);

      if (method !== 'GET') {
        const afterSnapshot = await snapshotClinicBState(clinicB);
        expect(afterSnapshot).toEqual(initialClinicBSnapshot);
      }
    });
  });
});
