/**
 * #1251 — Scheduled report worker.
 *
 * Every minute (the `report-schedule` job in the JobRegistry) the worker claims schedules whose `nextRunAt` is due, runs
 * the underlying query for the schedule's rolling window, records a
 * {@link ReportRunModel} entry and notifies recipients. Claiming uses an
 * atomic `findOneAndUpdate` that bumps `nextRunAt` forward so multiple API
 * instances never double-run the same schedule.
 */

import { randomUUID } from 'crypto';
import logger from '../../../utils/logger';
import { createNotification } from '../../notifications/notification.service';
import {
  ReportScheduleModel,
  ReportRunModel,
  ReportRunErrorCode,
  computeNextRun,
  type IReportSchedule,
} from '../models/report-schedule.model';
import { runQuery, QueryValidationError, type QueryDefinition } from './query-builder.service';
import { getReportTemplate } from './report-templates';

const BATCH = 20;

/** The schedule's `templateId` no longer resolves to a known report template. */
class ReportTemplateNotFoundError extends Error {
  constructor(templateId: string) {
    super(`Unknown template "${templateId}"`);
    this.name = 'ReportTemplateNotFoundError';
  }
}

function scheduleToQuery(schedule: IReportSchedule): QueryDefinition {
  const to = new Date();
  const from = new Date(to.getTime() - schedule.windowDays * 86400_000);
  const window = { from: from.toISOString(), to: to.toISOString() };

  if (schedule.templateId) {
    const template = getReportTemplate(schedule.templateId);
    if (!template) throw new ReportTemplateNotFoundError(schedule.templateId);
    return { ...template.query, ...window } as QueryDefinition;
  }
  return { ...(schedule.query as object), ...window } as QueryDefinition;
}

/**
 * Classify a run failure into a stable {@link ReportRunErrorCode} plus a
 * message that is safe to surface to API consumers (no PHI from the
 * underlying query/filter values — only schema field names and fixed,
 * generic text ever end up here).
 */
function classifyRunError(err: unknown): { code: ReportRunErrorCode; message: string } {
  if (err instanceof ReportTemplateNotFoundError) {
    return { code: ReportRunErrorCode.TEMPLATE_NOT_FOUND, message: err.message };
  }
  if (err instanceof QueryValidationError) {
    // QueryValidationError messages only ever reference schema field names,
    // operators, and allow-listed config values (see query-builder.service.ts)
    // — never actual filter/row values — so it's safe to return verbatim.
    return { code: ReportRunErrorCode.QUERY_VALIDATION_ERROR, message: err.message };
  }
  const mongoErr = err as { codeName?: string; code?: number };
  if (mongoErr?.codeName === 'MaxTimeMSExpired' || mongoErr?.code === 50) {
    return {
      code: ReportRunErrorCode.QUERY_TIMEOUT,
      message: 'The report query exceeded the time limit and was aborted.',
    };
  }
  // Deliberately generic: an unexpected driver/internal error's own message
  // is not vetted the way QueryValidationError's is, and could in principle
  // echo back more of the query than intended. The real error is still
  // logged server-side (with the traceId) for support/debugging.
  return {
    code: ReportRunErrorCode.INTERNAL_ERROR,
    message: 'An unexpected error occurred while running the report.',
  };
}

async function runDueSchedule(schedule: IReportSchedule & { _id: unknown }): Promise<void> {
  // Derived from schedule.windowDays alone (not the possibly-unbuildable
  // query), so a window is always available to record on the run even if
  // scheduleToQuery itself throws (e.g. a since-deleted template).
  const to = new Date();
  const from = new Date(to.getTime() - schedule.windowDays * 86400_000);

  try {
    // Previously built before this try block, so a template-not-found error
    // here propagated out of runDueSchedule uncaught instead of being
    // recorded as a failed run — fixed as part of #2099 since that failure
    // mode needs to reach the same classify/record path as any other.
    const query = scheduleToQuery(schedule);
    const result = await runQuery(query, schedule.clinicId);

    await ReportRunModel.create({
      scheduleId: schedule._id,
      clinicId: schedule.clinicId,
      status: 'success',
      rowCount: result.rowCount,
      elapsedMs: result.elapsedMs,
      window: { from, to },
    });

    await Promise.allSettled(
      schedule.recipients.map((recipient) =>
        createNotification({
          userId: recipient,
          clinicId: schedule.clinicId,
          type: 'report_ready',
          title: `Report ready: ${schedule.name}`,
          message: `${schedule.name} generated ${result.rowCount} rows for the last ${schedule.windowDays} days.`,
          metadata: {
            scheduleId: String(schedule._id),
            rowCount: result.rowCount,
            format: schedule.format,
          },
        }).catch(() => undefined)
      )
    );

    logger.info(
      { scheduleId: String(schedule._id), rows: result.rowCount, elapsedMs: result.elapsedMs },
      '[report-schedule] run complete'
    );
  } catch (err) {
    const traceId = randomUUID();
    const { code, message } = classifyRunError(err);
    await ReportRunModel.create({
      scheduleId: schedule._id,
      clinicId: schedule.clinicId,
      status: 'error',
      window: { from, to },
      error: message,
      errorCode: code,
      traceId,
    }).catch(() => undefined);
    logger.error(
      { err, scheduleId: String(schedule._id), errorCode: code, traceId },
      '[report-schedule] run failed'
    );
  }
}

export async function processDueReportSchedules(now: Date = new Date()): Promise<number> {
  let processed = 0;

  for (let i = 0; i < BATCH; i++) {
    // Atomically claim one due schedule and push its next run forward.
    const candidate = await ReportScheduleModel.findOne({
      isActive: true,
      nextRunAt: { $lte: now },
    })
      .sort({ nextRunAt: 1 })
      .lean();
    if (!candidate) break;

    const claimed = await ReportScheduleModel.findOneAndUpdate(
      { _id: candidate._id, nextRunAt: candidate.nextRunAt },
      {
        $set: {
          lastRunAt: now,
          nextRunAt: computeNextRun(candidate.cadence, candidate.hourUtc, now),
        },
      },
      { new: false }
    ).lean();

    // Lost the race to another instance — skip.
    if (!claimed) continue;

    await runDueSchedule(candidate as IReportSchedule & { _id: unknown });
    processed += 1;
  }

  return processed;
}
