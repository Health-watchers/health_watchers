import crypto from 'crypto';
import { Request, Response } from 'express';
import { addExportJob, getJobProgress } from '@api/services/batch-queue';
import { streamProgress } from '@api/services/progress-tracker';
import {
  streamPatientExport,
  streamPaymentExport,
  streamResearchExport,
} from '@api/services/streaming-export';
import { auditLog } from '@api/modules/audit/audit.service';
import type { AuditAction } from '@api/modules/audit/audit.model';
import logger from '@api/utils/logger';

const VALID_EXPORT_TYPES = ['patient', 'clinic', 'research', 'payment', 'report'] as const;
const VALID_STREAM_TYPES = ['patient', 'payment', 'research'] as const;
const VALID_STREAM_FORMATS = ['json', 'csv', 'xlsx'] as const;

type BatchExportType = (typeof VALID_EXPORT_TYPES)[number];
type StreamExportType = (typeof VALID_STREAM_TYPES)[number];
type StreamExportFormat = (typeof VALID_STREAM_FORMATS)[number];

function resolveAuditAction(exportType: string): AuditAction {
  if (exportType === 'payment') return 'PAYMENT_EXPORT';
  if (exportType === 'research') return 'EXPORT_RESEARCH_DATA';
  if (exportType === 'patient') return 'EXPORT_BULK_PATIENT_DATA';
  return 'EXPORT_PATIENT_DATA';
}

function getActorUserId(req: Request): string | undefined {
  return req.user?.userId ?? (req.user as { id?: string } | undefined)?.id;
}

export class BatchExportController {
  async startExport(req: Request, res: Response): Promise<void> {
    const userId = getActorUserId(req);
    const clinicId = req.user?.clinicId;
    const { type, format, dateFrom, dateTo } = req.body ?? {};

    if (!userId || !clinicId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!VALID_EXPORT_TYPES.includes(type as BatchExportType)) {
      await auditLog(
        {
          action: resolveAuditAction(String(type ?? 'patient')),
          resourceType: 'BatchExport',
          userId,
          clinicId,
          outcome: 'FAILURE',
          metadata: {
            exportType: type,
            format: format || 'json',
            reason: 'Invalid export type',
          },
        },
        req
      );
      res.status(400).json({ error: 'Invalid export type' });
      return;
    }

    const resolvedFormat = (format || 'json') as 'json' | 'csv' | 'xlsx' | 'pdf' | 'zip';

    try {
      const jobId = await addExportJob({
        type: type as BatchExportType,
        userId,
        clinicId,
        format: resolvedFormat,
        options: {
          dateFrom,
          dateTo,
        },
      });

      await auditLog(
        {
          action: resolveAuditAction(type),
          resourceType: 'BatchExport',
          resourceId: jobId,
          userId,
          clinicId,
          outcome: 'SUCCESS',
          metadata: {
            exportType: type,
            format: resolvedFormat,
            jobId,
            phase: 'queued',
            ...(dateFrom !== undefined ? { dateFrom } : {}),
            ...(dateTo !== undefined ? { dateTo } : {}),
          },
        },
        req
      );

      res.status(202).json({
        status: 'accepted',
        jobId,
        message: 'Export job started. Use the jobId to track progress.',
        progressUrl: `/api/v1/exports/progress/${jobId}`,
      });
    } catch (error) {
      logger.error({ error }, 'Failed to start export job');
      await auditLog(
        {
          action: resolveAuditAction(type),
          resourceType: 'BatchExport',
          userId,
          clinicId,
          outcome: 'FAILURE',
          metadata: {
            exportType: type,
            format: resolvedFormat,
            error: error instanceof Error ? error.message : 'Failed to start export job',
          },
        },
        req
      );
      res.status(500).json({ error: 'Failed to start export job' });
    }
  }

  async streamExport(req: Request, res: Response): Promise<void> {
    const userId = getActorUserId(req);
    const clinicId = req.user?.clinicId;
    const type = req.params.type ?? '';
    const format = (req.params.format ?? '').toLowerCase();

    if (!userId || !clinicId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (
      !VALID_STREAM_TYPES.includes(type as StreamExportType) ||
      !VALID_STREAM_FORMATS.includes(format as StreamExportFormat)
    ) {
      await auditLog(
        {
          action: resolveAuditAction(type),
          resourceType: 'BatchExport',
          userId,
          clinicId,
          outcome: 'FAILURE',
          metadata: {
            exportType: type,
            format,
            reason: 'Invalid export type or format',
          },
        },
        req
      );
      res.status(400).json({ error: 'Invalid export type or format' });
      return;
    }

    const jobId = `direct-${crypto.randomUUID()}`;
    const streamFormat = format as StreamExportFormat;

    try {
      const { addExportJob: addJob } = await import('@api/services/batch-queue');
      await addJob({
        type: type as StreamExportType,
        userId,
        clinicId,
        format: streamFormat,
      });

      const dateFrom = req.query.dateFrom ? new Date(req.query.dateFrom as string) : undefined;
      const dateTo = req.query.dateTo ? new Date(req.query.dateTo as string) : undefined;

      const onBeforeEnd = async ({ recordCount }: { recordCount: number }) => {
        await auditLog(
          {
            action: resolveAuditAction(type),
            resourceType: 'BatchExport',
            resourceId: jobId,
            userId,
            clinicId,
            outcome: 'SUCCESS',
            metadata: {
              exportType: type,
              format: streamFormat,
              jobId,
              recordCount,
              ...(dateFrom ? { dateFrom: dateFrom.toISOString() } : {}),
              ...(dateTo ? { dateTo: dateTo.toISOString() } : {}),
            },
          },
          req
        );
      };

      switch (type as StreamExportType) {
        case 'patient':
          await streamPatientExport(res, {
            jobId,
            clinicId,
            format: streamFormat,
            ...(dateFrom ? { dateFrom } : {}),
            ...(dateTo ? { dateTo } : {}),
            onBeforeEnd,
          });
          break;
        case 'payment':
          await streamPaymentExport(res, {
            jobId,
            clinicId,
            format: streamFormat,
            ...(dateFrom ? { dateFrom } : {}),
            ...(dateTo ? { dateTo } : {}),
            onBeforeEnd,
          });
          break;
        case 'research':
          await streamResearchExport(res, { jobId, onBeforeEnd });
          break;
      }
    } catch (error) {
      logger.error({ error, jobId }, 'Failed to stream export');
      await auditLog(
        {
          action: resolveAuditAction(type),
          resourceType: 'BatchExport',
          resourceId: jobId,
          userId,
          clinicId,
          outcome: 'FAILURE',
          metadata: {
            exportType: type,
            format: streamFormat,
            jobId,
            error: error instanceof Error ? error.message : 'Export failed',
          },
        },
        req
      );
      if (!res.headersSent) {
        res.status(500).json({ error: 'Export failed' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  async getProgress(req: Request, res: Response): Promise<void> {
    const jobId = req.params.jobId ?? '';
    const progress = getJobProgress(jobId);

    if (
      !progress ||
      (progress.clinicId &&
        req.user?.role !== 'SUPER_ADMIN' &&
        progress.clinicId !== req.user?.clinicId)
    ) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    res.json({ jobId, progress });
  }

  async streamProgressSSE(req: Request, res: Response): Promise<void> {
    const jobId = req.params.jobId ?? '';
    const progress = getJobProgress(jobId);
    if (
      progress?.clinicId &&
      req.user?.role !== 'SUPER_ADMIN' &&
      progress.clinicId !== req.user?.clinicId
    ) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    streamProgress(jobId, res);
  }
}

export const batchExportController = new BatchExportController();
