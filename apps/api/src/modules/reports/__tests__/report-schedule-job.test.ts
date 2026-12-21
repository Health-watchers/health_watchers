import { runQuery, QueryValidationError } from '../analytics/query-builder.service';
import { getReportTemplate } from '../analytics/report-templates';
import { ReportRunModel, ReportRunErrorCode } from '../models/report-schedule.model';

jest.mock('../analytics/query-builder.service', () => ({
  ...jest.requireActual('../analytics/query-builder.service'),
  runQuery: jest.fn(),
}));
jest.mock('../analytics/report-templates', () => ({
  getReportTemplate: jest.fn(),
}));
jest.mock('../models/report-schedule.model', () => ({
  ...jest.requireActual('../models/report-schedule.model'),
  ReportRunModel: { create: jest.fn() },
}));
jest.mock('../../notifications/notification.service', () => ({
  createNotification: jest.fn(),
}));
jest.mock('@api/utils/logger');

// Import after the mocks above so the module under test picks up the mocked
// dependencies rather than the real ones.
const { processDueReportSchedules } = require('../analytics/report-schedule-job');
const mockLogger = require('@api/utils/logger').default;

function baseSchedule(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'run-schedule-1',
    clinicId: 'clinic-1',
    name: 'Weekly patients',
    cadence: 'weekly',
    hourUtc: 6,
    windowDays: 7,
    format: 'json',
    recipients: [],
    isActive: true,
    nextRunAt: new Date(Date.now() - 1000),
    createdBy: 'user-1',
    ...overrides,
  };
}

describe('report-schedule-job — structured failure reporting (#2099)', () => {
  const ReportScheduleModel = require('../models/report-schedule.model').ReportScheduleModel;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function mockOneDueSchedule(schedule: ReturnType<typeof baseSchedule>) {
    jest
      .spyOn(ReportScheduleModel, 'findOne')
      .mockReturnValueOnce({ sort: () => ({ lean: () => Promise.resolve(schedule) }) })
      .mockReturnValueOnce({ sort: () => ({ lean: () => Promise.resolve(null) }) });
    jest
      .spyOn(ReportScheduleModel, 'findOneAndUpdate')
      .mockReturnValue({ lean: () => Promise.resolve(schedule) });
  }

  it('records a QUERY_VALIDATION_ERROR run with a trace ID that matches the logged failure', async () => {
    const schedule = baseSchedule({ query: { source: 'patients' } });
    mockOneDueSchedule(schedule);
    (getReportTemplate as jest.Mock).mockReturnValue(undefined);
    (runQuery as jest.Mock).mockRejectedValue(new QueryValidationError('"status" is not groupable'));

    const processed = await processDueReportSchedules();

    expect(processed).toBe(1);
    expect(ReportRunModel.create).toHaveBeenCalledTimes(1);
    const run = (ReportRunModel.create as jest.Mock).mock.calls[0][0];

    expect(run.status).toBe('error');
    expect(run.errorCode).toBe(ReportRunErrorCode.QUERY_VALIDATION_ERROR);
    expect(run.error).toBe('"status" is not groupable');
    expect(typeof run.traceId).toBe('string');
    expect(run.traceId.length).toBeGreaterThan(0);

    // The same traceId that was persisted on the run must be the one that
    // shows up in the server-side log entry, so a support engineer can
    // correlate the API-visible failure with the real log line.
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ traceId: run.traceId, errorCode: ReportRunErrorCode.QUERY_VALIDATION_ERROR }),
      '[report-schedule] run failed'
    );
  });

  it('records a TEMPLATE_NOT_FOUND run instead of throwing uncaught when templateId no longer resolves', async () => {
    const schedule = baseSchedule({ templateId: 'deleted-template' });
    mockOneDueSchedule(schedule);
    (getReportTemplate as jest.Mock).mockReturnValue(undefined);

    const processed = await processDueReportSchedules();

    expect(processed).toBe(1);
    const run = (ReportRunModel.create as jest.Mock).mock.calls[0][0];
    expect(run.status).toBe('error');
    expect(run.errorCode).toBe(ReportRunErrorCode.TEMPLATE_NOT_FOUND);
    expect(run.error).toContain('deleted-template');
    expect(run.traceId).toBeTruthy();
    // runQuery is never reached once the template lookup fails.
    expect(runQuery).not.toHaveBeenCalled();
  });

  it('replaces an unexpected driver error message with a generic one to avoid echoing query internals', async () => {
    const schedule = baseSchedule({ query: { source: 'patients' } });
    mockOneDueSchedule(schedule);
    (getReportTemplate as jest.Mock).mockReturnValue(undefined);
    (runQuery as jest.Mock).mockRejectedValue(
      new Error('connection to mongodb replica set failed: ECONNRESET at 10.0.4.12:27017')
    );

    await processDueReportSchedules();

    const run = (ReportRunModel.create as jest.Mock).mock.calls[0][0];
    expect(run.errorCode).toBe(ReportRunErrorCode.INTERNAL_ERROR);
    expect(run.error).toBe('An unexpected error occurred while running the report.');
    expect(run.error).not.toContain('10.0.4.12');
  });

  it('classifies a MaxTimeMSExpired driver error as QUERY_TIMEOUT', async () => {
    const schedule = baseSchedule({ query: { source: 'patients' } });
    mockOneDueSchedule(schedule);
    (getReportTemplate as jest.Mock).mockReturnValue(undefined);
    const timeoutErr = Object.assign(new Error('operation exceeded time limit'), {
      codeName: 'MaxTimeMSExpired',
      code: 50,
    });
    (runQuery as jest.Mock).mockRejectedValue(timeoutErr);

    await processDueReportSchedules();

    const run = (ReportRunModel.create as jest.Mock).mock.calls[0][0];
    expect(run.errorCode).toBe(ReportRunErrorCode.QUERY_TIMEOUT);
  });
});
