const mockUserFindById = jest.fn();
jest.mock('../../auth/models/user.model', () => ({
  UserModel: { findById: mockUserFindById },
}));

const mockCreateNotification = jest.fn().mockResolvedValue(undefined);
jest.mock('../../notifications/notification.service', () => ({
  createNotification: mockCreateNotification,
}));

const mockEmitToClinic = jest.fn();
const mockEmitToUser = jest.fn();
jest.mock('@api/realtime/socket', () => ({
  emitToClinic: mockEmitToClinic,
  emitToUser: mockEmitToUser,
}));

const mockAuditCreate = jest.fn().mockResolvedValue(undefined);
jest.mock('../../audit/audit.model', () => ({
  AuditLogModel: { create: mockAuditCreate },
}));

const mockSendEmail = jest.fn().mockResolvedValue(undefined);
jest.mock('@api/lib/email.service', () => ({
  sendEmail: mockSendEmail,
}));

jest.mock('@api/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  detectCriticalValues,
  escalateCriticalLabResult,
  normalizeLabResults,
} from '../critical-value.service';

describe('detectCriticalValues', () => {
  it('returns not critical for an empty or null result list', () => {
    expect(detectCriticalValues([])).toEqual({ isCritical: false });
    expect(detectCriticalValues(null)).toEqual({ isCritical: false });
    expect(detectCriticalValues(undefined)).toEqual({ isCritical: false });
  });

  it('flags critically low potassium', () => {
    const result = detectCriticalValues([
      { parameter: 'Potassium', value: '2.0', unit: 'mmol/L', referenceRange: '3.5-5.0' },
    ]);
    expect(result.isCritical).toBe(true);
    expect(result.criticalReason).toMatch(/Potassium critically low/);
  });

  it('flags critically high glucose', () => {
    const result = detectCriticalValues([
      { parameter: 'Glucose', value: '600', unit: 'mg/dL', referenceRange: '70-100' },
    ]);
    expect(result.isCritical).toBe(true);
    expect(result.criticalReason).toMatch(/Glucose critically high/);
  });

  it('is case-insensitive when matching parameter names', () => {
    const result = detectCriticalValues([
      { parameter: 'potassium', value: '2.0', unit: 'mmol/L', referenceRange: '3.5-5.0' },
    ]);
    expect(result.isCritical).toBe(true);
  });

  it('returns not critical for values within normal range', () => {
    const result = detectCriticalValues([
      { parameter: 'Potassium', value: '4.0', unit: 'mmol/L', referenceRange: '3.5-5.0' },
    ]);
    expect(result.isCritical).toBe(false);
  });

  it('ignores parameters without a known threshold', () => {
    const result = detectCriticalValues([
      { parameter: 'Cholesterol', value: '999', unit: 'mg/dL', referenceRange: '<200' },
    ]);
    expect(result.isCritical).toBe(false);
  });

  it('ignores non-numeric values', () => {
    const result = detectCriticalValues([
      { parameter: 'Potassium', value: 'N/A', unit: 'mmol/L', referenceRange: '3.5-5.0' },
    ]);
    expect(result.isCritical).toBe(false);
  });

  it('returns the first critical value found and stops scanning', () => {
    const result = detectCriticalValues([
      { parameter: 'Potassium', value: '2.0', unit: 'mmol/L', referenceRange: '3.5-5.0' },
      { parameter: 'Glucose', value: '600', unit: 'mg/dL', referenceRange: '70-100' },
    ]);
    expect(result.criticalReason).toMatch(/Potassium/);
  });

  it('respects a one-sided threshold (no critical low for Creatinine)', () => {
    const result = detectCriticalValues([
      { parameter: 'Creatinine', value: '0.01', unit: 'mg/dL', referenceRange: '0.6-1.2' },
    ]);
    expect(result.isCritical).toBe(false);
  });

  it('handles entries using `name` without optional unit, referenceRange, or flag (#2032)', () => {
    const result = detectCriticalValues([
      null,
      { name: 'Potassium', value: '7.1' },
    ]);
    expect(result.isCritical).toBe(true);
    expect(result.criticalReason).toBe('Potassium critically high: 7.1 (threshold: > 6.5)');
  });

  it('does not throw when parameter, name, unit, or value are null/undefined', () => {
    const result = detectCriticalValues([
      { parameter: null, name: null, value: null, unit: null, referenceRange: null, flag: null },
      { name: 'Glucose', value: '550', unit: null, referenceRange: undefined, flag: undefined },
    ]);
    expect(result.isCritical).toBe(true);
    expect(result.criticalReason).toBe('Glucose critically high: 550 (threshold: > 500)');
  });

  it('escalates explicit critical/HH/LL flags even when optional interpretation fields are absent', () => {
    const result = detectCriticalValues([
      { name: 'D-Dimer', value: '5000', flag: 'critical' },
    ]);
    expect(result.isCritical).toBe(true);
    expect(result.criticalReason).toBe('D-Dimer flagged critical: 5000');
  });
});

describe('normalizeLabResults', () => {
  it('maps `name` to `parameter` and omits absent optional fields', () => {
    const normalized = normalizeLabResults([
      null,
      { name: 'Potassium', value: '6.9', unit: undefined, referenceRange: null },
    ]);
    expect(normalized).toEqual([{ parameter: 'Potassium', name: 'Potassium', value: '6.9' }]);
  });
});

describe('escalateCriticalLabResult (#2032)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('escalates to clinic Socket.IO and audit log even when orderedBy is null', async () => {
    await escalateCriticalLabResult({
      labResult: {
        _id: 'lab-1',
        patientId: 'pat-1',
        clinicId: 'clinic-1',
        orderedBy: null,
        testName: null,
      },
      criticalReason: undefined,
      actorUserId: 'user-1',
      actorClinicId: 'clinic-1',
    });

    expect(mockUserFindById).not.toHaveBeenCalled();
    expect(mockEmitToClinic).toHaveBeenCalledWith('clinic-1', 'lab:critical', {
      labResultId: 'lab-1',
      patientId: 'pat-1',
      reason: 'Critical lab value detected',
      testName: 'Lab Test',
    });
    expect(mockAuditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CRITICAL_LAB_RESULT',
        clinicId: 'clinic-1',
        resourceId: 'lab-1',
      })
    );
  });

  it('escalates to clinic and audit log even when doctor record is missing or lacks email', async () => {
    mockUserFindById.mockReturnValue({ lean: jest.fn().mockResolvedValue({ _id: 'doc-1' }) });

    await escalateCriticalLabResult({
      labResult: {
        _id: 'lab-2',
        patientId: 'pat-2',
        clinicId: 'clinic-1',
        orderedBy: 'doc-1',
        testName: 'BMP',
      },
      criticalReason: 'Potassium critically high: 7.0',
      actorUserId: 'nurse-1',
      actorClinicId: 'clinic-1',
    });

    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockEmitToUser).toHaveBeenCalledWith('doc-1', 'lab:critical', expect.any(Object));
    expect(mockEmitToClinic).toHaveBeenCalledWith('clinic-1', 'lab:critical', expect.any(Object));
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
  });

  it('continues escalating across other channels if notification or email fails', async () => {
    mockUserFindById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: 'doc-1', email: 'doc@clinic.org' }),
    });
    mockCreateNotification.mockRejectedValueOnce(new Error('Notification DB down'));
    mockSendEmail.mockRejectedValueOnce(new Error('SMTP timeout'));

    await expect(
      escalateCriticalLabResult({
        labResult: {
          _id: 'lab-3',
          patientId: 'pat-3',
          clinicId: 'clinic-1',
          orderedBy: 'doc-1',
          testName: 'Troponin',
        },
        criticalReason: 'Troponin critically high: 1.2',
        actorUserId: 'nurse-1',
        actorClinicId: 'clinic-1',
      })
    ).resolves.toBeUndefined();

    expect(mockEmitToClinic).toHaveBeenCalledTimes(1);
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
  });
});
