/**
 * Unit tests for GET /api/v1/payments/analytics
 * Tests role-based access control for clinic filter parameter
 */

process.env.MONGO_URI = 'mongodb://localhost:27017/test';
process.env.JWT_ACCESS_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.JWT_REFRESH_TOKEN_SECRET = 'abcdefghijklmnopqrstuvwxyz012345';
process.env.API_PORT = '3001';

jest.mock('@health-watchers/config', () => ({
  config: {
    jwt: {
      accessTokenSecret: 'test-access-secret',
      refreshTokenSecret: 'test-refresh-secret',
      issuer: 'health-watchers-api',
      audience: 'health-watchers-client',
    },
    apiPort: '3001',
    nodeEnv: 'test',
    mongoUri: '',
    stellarNetwork: 'testnet',
    stellarHorizonUrl: '',
    stellarSecretKey: '',
    stellar: { network: 'testnet', horizonUrl: '', secretKey: '', platformPublicKey: '' },
    supportedAssets: ['XLM'],
    stellarServiceUrl: '',
    geminiApiKey: '',
    fieldEncryptionKey: '',
  },
}));

jest.mock('@api/modules/auth/auth.controller', () => ({ authRoutes: require('express').Router() }));
jest.mock('@api/modules/patients/patients.controller', () => ({
  patientRoutes: require('express').Router(),
}));
jest.mock('@api/modules/encounters/encounters.controller', () => ({
  encounterRoutes: require('express').Router(),
}));
jest.mock('@api/modules/ai/ai.routes', () => require('express').Router());
jest.mock('@api/modules/dashboard/dashboard.routes', () => require('express').Router());
jest.mock('@api/modules/appointments/appointments.controller', () => ({
  appointmentRoutes: require('express').Router(),
}));
jest.mock('@api/modules/clinics/clinics.controller', () => ({
  clinicRoutes: require('express').Router(),
}));

jest.mock('@api/config/db', () => ({
  connectDB: jest.fn().mockReturnValue(new Promise(() => {})),
}));
jest.mock('@api/docs/swagger', () => ({ setupSwagger: jest.fn() }));
jest.mock('@api/modules/payments/services/payment-expiration-job', () => ({
  startPaymentExpirationJob: jest.fn(),
  stopPaymentExpirationJob: jest.fn(),
}));
jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

// Mock the analytics service
jest.mock('../services/analytics.service', () => ({
  getPaymentAnalytics: jest.fn().mockResolvedValue({
    totalRevenue: { xlm: '1000', usdc: '500', usdEquivalent: '1500' },
    revenueByPeriod: [],
    successRate: 95.5,
    transactionCount: { total: 100, success: 95, failed: 5 },
    currencyDistribution: [
      { currency: 'XLM', amount: '1000', usdEquivalent: '1000' },
      { currency: 'USDC', amount: '500', usdEquivalent: '500' },
    ],
    feeStrategyBreakdown: [],
    topDiagnosesByRevenue: [],
    encounterPaymentLinks: [],
  }),
}));

import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '@api/app';
import { getPaymentAnalytics } from '../services/analytics.service';

const CLINIC_A = '507f1f77bcf86cd799439011';
const CLINIC_B = '507f1f77bcf86cd799439012';
const SUPER_ADMIN_USER_ID = '507f1f77bcf86cd799439020';
const CLINIC_ADMIN_USER_ID = '507f1f77bcf86cd799439021';
const DOCTOR_USER_ID = '507f1f77bcf86cd799439022';

function makeToken(role: string, clinicId: string, userId: string): string {
  return jwt.sign(
    {
      userId,
      email: `test-${role}@example.com`,
      role,
      clinic: clinicId,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    'test-access-secret',
    { issuer: 'health-watchers-api', audience: 'health-watchers-client' }
  );
}

describe('GET /api/v1/payments/analytics', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('SUPER_ADMIN clinic filter', () => {
    it('should allow SUPER_ADMIN to query a different clinic', async () => {
      const token = makeToken('SUPER_ADMIN', CLINIC_A, SUPER_ADMIN_USER_ID);

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ clinicId: CLINIC_B, groupBy: 'month' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(getPaymentAnalytics).toHaveBeenCalledWith(
        CLINIC_B, // Should use the queried clinic ID
        expect.any(Date),
        expect.any(Date),
        'month'
      );
    });

    it('should use SUPER_ADMIN own clinic when no clinicId provided', async () => {
      const token = makeToken('SUPER_ADMIN', CLINIC_A, SUPER_ADMIN_USER_ID);

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ groupBy: 'month' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(getPaymentAnalytics).toHaveBeenCalledWith(
        CLINIC_A, // Should use their own clinic ID
        expect.any(Date),
        expect.any(Date),
        'month'
      );
    });
  });

  describe('Non-SUPER_ADMIN clinic filter restriction', () => {
    it('should ignore clinicId parameter from CLINIC_ADMIN', async () => {
      const token = makeToken('CLINIC_ADMIN', CLINIC_A, CLINIC_ADMIN_USER_ID);

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ clinicId: CLINIC_B, groupBy: 'month' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(getPaymentAnalytics).toHaveBeenCalledWith(
        CLINIC_A, // Should use their own clinic ID, not the queried one
        expect.any(Date),
        expect.any(Date),
        'month'
      );
    });

    it('should ignore clinicId parameter from DOCTOR', async () => {
      const token = makeToken('DOCTOR', CLINIC_A, DOCTOR_USER_ID);

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ clinicId: CLINIC_B, groupBy: 'month' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(getPaymentAnalytics).toHaveBeenCalledWith(
        CLINIC_A, // Should use their own clinic ID, not the queried one
        expect.any(Date),
        expect.any(Date),
        'month'
      );
    });

    it('should use own clinic when non-super-admin provides no clinicId', async () => {
      const token = makeToken('NURSE', CLINIC_A, 'nurse-user-id');

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ groupBy: 'day' });

      expect(res.status).toBe(200);
      expect(getPaymentAnalytics).toHaveBeenCalledWith(
        CLINIC_A,
        expect.any(Date),
        expect.any(Date),
        'day'
      );
    });
  });

  describe('Authentication and authorization', () => {
    it('should return 401 for unauthenticated requests', async () => {
      const res = await request(app).get('/api/v1/payments/analytics').query({ groupBy: 'month' });

      expect(res.status).toBe(401);
    });

    it('should allow all authorized roles to access analytics', async () => {
      const roles = ['SUPER_ADMIN', 'CLINIC_ADMIN', 'DOCTOR', 'NURSE', 'ASSISTANT', 'READ_ONLY'];

      for (const role of roles) {
        const token = makeToken(role, CLINIC_A, `${role}-user-id`);
        const res = await request(app)
          .get('/api/v1/payments/analytics')
          .set('Authorization', `Bearer ${token}`)
          .query({ groupBy: 'month' });

        expect(res.status).toBe(200);
        expect(res.body.status).toBe('success');
      }
    });
  });

  describe('Query parameters', () => {
    it('should handle custom date ranges', async () => {
      const token = makeToken('CLINIC_ADMIN', CLINIC_A, CLINIC_ADMIN_USER_ID);
      const from = '2024-01-01T00:00:00Z';
      const to = '2024-01-31T23:59:59Z';

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ from, to, groupBy: 'week' });

      expect(res.status).toBe(200);
      expect(getPaymentAnalytics).toHaveBeenCalledWith(
        CLINIC_A,
        new Date(from),
        new Date(to),
        'week'
      );
    });

    it('should use default date range (30 days) when not provided', async () => {
      const token = makeToken('DOCTOR', CLINIC_A, DOCTOR_USER_ID);

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ groupBy: 'month' });

      expect(res.status).toBe(200);
      const calls = (getPaymentAnalytics as jest.Mock).mock.calls[0];
      const [, fromDate, toDate] = calls;
      
      const daysDiff = (toDate.getTime() - fromDate.getTime()) / (1000 * 60 * 60 * 24);
      expect(Math.abs(daysDiff - 30)).toBeLessThan(1); // Allow small floating point variance
    });

    it('should validate groupBy parameter', async () => {
      const token = makeToken('CLINIC_ADMIN', CLINIC_A, CLINIC_ADMIN_USER_ID);

      const res = await request(app)
        .get('/api/v1/payments/analytics')
        .set('Authorization', `Bearer ${token}`)
        .query({ groupBy: 'invalid' });

      expect(res.status).toBe(400); // Should reject invalid groupBy value
    });
  });
});
