import { Response } from 'express';
import { PatientModel } from '@api/modules/patients/models/patient.model';
import { EncounterModel } from '@api/modules/encounters/encounter.model';
import { PaymentRecordModel } from '@api/modules/payments/models/payment-record.model';
import { Types } from 'mongoose';
import logger from '@api/utils/logger';
import { updateJobProgress } from '@api/services/batch-queue';
import { StreamingCsvGenerator } from '@api/utils/streaming-csv';
import { anonymizeBatch } from '@health-watchers/anonymize';

// #1072 — Batch size controls how many documents are buffered in memory at once.
//          1 000 rows ≈ 1–2 MB for typical patient records — safe for a 256 MB heap.
const BATCH_SIZE = 1000;
// Report progress every PROGRESS_INTERVAL records to reduce lock contention.
const PROGRESS_INTERVAL = 200;

export interface StreamingExportOptions {
  jobId: string;
  clinicId: string;
  format: 'json' | 'csv' | 'xlsx';
  dateFrom?: Date;
  dateTo?: Date;
  /** #2055 — Abort signal propagated from the HTTP request so cancelled exports stop work. */
  signal?: AbortSignal;
  onBeforeEnd?: (stats: { recordCount: number }) => Promise<void>;
}

/**
 * #2055 — Thrown internally when an export is cancelled by the client.
 * Caught by the export functions so the job is marked `cancelled` rather than `failed`.
 */
export class ExportCancelledError extends Error {
  constructor(message = 'Export cancelled') {
    super(message);
    this.name = 'ExportCancelledError';
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ExportCancelledError();
  }
}

/**
 * #2055 — Derive an AbortSignal that fires when the client disconnects.
 * Uses `res.on('close')` (fires on both normal end and premature abort) and
 * `req.on('aborted')` when available. Returns a cleanup function to remove listeners.
 */
export function createRequestAbortSignal(res: Response): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const req = (res as any).req;

  const onClose = () => {
    // Only abort if the response has not finished normally.
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  const onAborted = () => controller.abort();

  res.on('close', onClose);
  if (req && typeof req.on === 'function') {
    req.on('aborted', onAborted);
  }

  const cleanup = () => {
    res.off('close', onClose);
    if (req && typeof req.off === 'function') {
      req.off('aborted', onAborted);
    }
  };

  return { signal: controller.signal, cleanup };
}

function handleExportError(
  error: unknown,
  res: Response,
  jobId: string,
  label: string
): void {
  if (error instanceof ExportCancelledError) {
    logger.info({ jobId }, `${label} cancelled by client`);
    updateJobProgress(jobId, { status: 'cancelled' });
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        // ignore — socket may already be destroyed
      }
    }
    return;
  }

  logger.error({ jobId, error }, `${label} failed`);
  updateJobProgress(jobId, {
    status: 'failed',
    error: error instanceof Error ? error.message : 'Unknown error',
  });
  if (!res.headersSent) res.status(500).json({ error: 'Export failed' });
}

function sanitize(doc: Record<string, any>): Record<string, any> {
  const { _id, __v, password, mfaSecret, resetPasswordTokenHash, resetPasswordExpiresAt, ...safe } =
    doc;
  return safe;
}

async function estimateTotalRecords(
  type: string,
  clinicId: string,
  options?: Pick<StreamingExportOptions, 'dateFrom' | 'dateTo'>
): Promise<number> {
  const filter: Record<string, any> = {};

  switch (type) {
    case 'patients':
      filter.clinicId = clinicId;
      break;
    case 'encounters': {
      // #1072 — Use only _id projection to minimise memory for the sub-query
      const patientIds = await PatientModel.find({ clinicId })
        .select('_id')
        .lean()
        .then((docs) => docs.map((d) => d._id));
      filter.patientId = { $in: patientIds };
      break;
    }
    case 'payments':
      filter.clinicId = clinicId;
      break;
  }

  if (options?.dateFrom || options?.dateTo) {
    filter.createdAt = {};
    if (options.dateFrom) filter.createdAt.$gte = options.dateFrom;
    if (options.dateTo) filter.createdAt.$lte = options.dateTo;
  }

  const model =
    type === 'patients'
      ? PatientModel
      : type === 'encounters'
        ? EncounterModel
        : PaymentRecordModel;

  return model.countDocuments(filter);
}

// ── Patient export ─────────────────────────────────────────────────────────────
export async function streamPatientExport(
  res: Response,
  options: StreamingExportOptions
): Promise<void> {
  const { jobId, clinicId, format } = options;
  const { signal, cleanup } = createRequestAbortSignal(res);
  const abortSignal = options.signal ?? signal;
  let cursor: any;
  let transform: any;

  try {
    throwIfAborted(abortSignal);
    const totalRecords = await estimateTotalRecords('patients', clinicId, options);
    throwIfAborted(abortSignal);
    updateJobProgress(jobId, { total: totalRecords, status: 'processing' });

    const filter: Record<string, any> = { clinicId };
    if (options.dateFrom || options.dateTo) {
      filter.createdAt = {};
      if (options.dateFrom) filter.createdAt.$gte = options.dateFrom;
      if (options.dateTo) filter.createdAt.$lte = options.dateTo;
    }

    // #1072 — batchSize on the cursor limits Mongoose's internal document buffer
    cursor = PatientModel.find(filter).lean().cursor({ batchSize: BATCH_SIZE });

    let processed = 0;
    if (format === 'csv') {
      const headers = [
        'systemId',
        'firstName',
        'lastName',
        'dateOfBirth',
        'sex',
        'contactNumber',
        'address',
        'isActive',
        'createdAt',
      ];
      const csvGenerator = new StreamingCsvGenerator({ headers });
      transform = csvGenerator.createTransformStream();

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="patients-export.csv"');
      res.setHeader('Transfer-Encoding', 'chunked');
      transform.pipe(res);

      for await (const doc of cursor) {
        throwIfAborted(abortSignal);
        transform.write([sanitize(doc as Record<string, any>)]);
        processed++;
        // #1072 — updateJobProgress now auto-computes ETA & percentage
        if (processed % PROGRESS_INTERVAL === 0) {
          updateJobProgress(jobId, { processed });
        }
      }
      await options.onBeforeEnd?.({ recordCount: processed });
      updateJobProgress(jobId, { processed: totalRecords, status: 'completed' });
      await new Promise<void>((resolve) => {
        res.once('finish', resolve);
        transform.end();
      });
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename="patients-export.json"');
      res.setHeader('Transfer-Encoding', 'chunked');

      res.write('[\n');
      let first = true;
      for await (const doc of cursor) {
        throwIfAborted(abortSignal);
        if (!first) res.write(',\n');
        res.write(JSON.stringify(sanitize(doc as Record<string, any>), null, 2));
        first = false;
        processed++;
        if (processed % PROGRESS_INTERVAL === 0) {
          updateJobProgress(jobId, { processed });
        }
      }
      res.write('\n]');
      await options.onBeforeEnd?.({ recordCount: processed });
      updateJobProgress(jobId, { processed: totalRecords, status: 'completed' });
      res.end();
    }

    throwIfAborted(abortSignal);
    updateJobProgress(jobId, { processed: totalRecords, status: 'completed' });
    res.end();
  } catch (error) {
    handleExportError(error, res, jobId, 'Patient export');
  } finally {
    cleanup();
    // #2055 — Release server-side cursor and stream resources on abort or completion.
    try {
      if (cursor && typeof cursor.close === 'function') await cursor.close();
    } catch {
      // ignore cleanup errors
    }
    try {
      if (transform && typeof transform.destroy === 'function') transform.destroy();
    } catch {
      // ignore cleanup errors
    }
  }
}

// ── Payment export ─────────────────────────────────────────────────────────────
export async function streamPaymentExport(
  res: Response,
  options: StreamingExportOptions
): Promise<void> {
  const { jobId, clinicId, format } = options;
  const { signal, cleanup } = createRequestAbortSignal(res);
  const abortSignal = options.signal ?? signal;
  let cursor: any;
  let transform: any;

  try {
    throwIfAborted(abortSignal);
    const totalRecords = await estimateTotalRecords('payments', clinicId, options);
    throwIfAborted(abortSignal);
    updateJobProgress(jobId, { total: totalRecords, status: 'processing' });

    const filter: Record<string, any> = { clinicId };
    if (options.dateFrom || options.dateTo) {
      filter.createdAt = {};
      if (options.dateFrom) filter.createdAt.$gte = options.dateFrom;
      if (options.dateTo) filter.createdAt.$lte = options.dateTo;
    }

    cursor = PaymentRecordModel.find(filter).lean().cursor({ batchSize: BATCH_SIZE });

    let processed = 0;
    if (format === 'csv') {
      const headers = [
        'id',
        'amount',
        'assetCode',
        'status',
        'fromAddress',
        'toAddress',
        'memo',
        'txHash',
        'createdAt',
      ];
      const csvGenerator = new StreamingCsvGenerator({ headers });
      transform = csvGenerator.createTransformStream();

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="payments-export.csv"');
      res.setHeader('Transfer-Encoding', 'chunked');
      transform.pipe(res);

      for await (const doc of cursor) {
        throwIfAborted(abortSignal);
        transform.write([sanitize(doc as Record<string, any>)]);
        processed++;
        if (processed % PROGRESS_INTERVAL === 0) {
          updateJobProgress(jobId, { processed });
        }
      }
      await options.onBeforeEnd?.({ recordCount: processed });
      updateJobProgress(jobId, { processed: totalRecords, status: 'completed' });
      await new Promise<void>((resolve) => {
        res.once('finish', resolve);
        transform.end();
      });
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename="payments-export.json"');
      res.setHeader('Transfer-Encoding', 'chunked');

      res.write('[\n');
      let first = true;
      for await (const doc of cursor) {
        throwIfAborted(abortSignal);
        if (!first) res.write(',\n');
        res.write(JSON.stringify(sanitize(doc as Record<string, any>), null, 2));
        first = false;
        processed++;
        if (processed % PROGRESS_INTERVAL === 0) {
          updateJobProgress(jobId, { processed });
        }
      }
      res.write('\n]');
      await options.onBeforeEnd?.({ recordCount: processed });
      updateJobProgress(jobId, { processed: totalRecords, status: 'completed' });
      res.end();
    }

    throwIfAborted(abortSignal);
    updateJobProgress(jobId, { processed: totalRecords, status: 'completed' });
    res.end();
  } catch (error) {
    handleExportError(error, res, jobId, 'Payment export');
  } finally {
    cleanup();
    try {
      if (cursor && typeof cursor.close === 'function') await cursor.close();
    } catch {
      // ignore cleanup errors
    }
    try {
      if (transform && typeof transform.destroy === 'function') transform.destroy();
    } catch {
      // ignore cleanup errors
    }
  }
}

// ── Research export ────────────────────────────────────────────────────────────
export async function streamResearchExport(
  res: Response,
  options: {
    jobId: string;
    signal?: AbortSignal;
    onBeforeEnd?: (stats: { recordCount: number }) => Promise<void>;
  }
): Promise<void> {
  const { jobId } = options;
  const { signal, cleanup } = createRequestAbortSignal(res);
  const abortSignal = options.signal ?? signal;
  let cursor: any;

  try {
    throwIfAborted(abortSignal);
    const totalRecords = await PatientModel.countDocuments();
    throwIfAborted(abortSignal);
    updateJobProgress(jobId, { total: totalRecords, status: 'processing' });

    // #1072 — batchSize limits how many documents Mongoose prefetches from MongoDB
    cursor = PatientModel.find().lean().cursor({ batchSize: BATCH_SIZE });

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="research-export.json"');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.write(
      `{\n  "status": "success",\n  "exportedAt": "${new Date().toISOString()}",\n  "data": [\n`
    );

    let processed = 0;
    let first = true;
    let batch: any[] = [];

    for await (const doc of cursor) {
      throwIfAborted(abortSignal);
      batch.push(doc);

      if (batch.length >= BATCH_SIZE) {
        // #1072 — Anonymize in batches to reduce GC pressure vs. per-document calls
        const anonymized = anonymizeBatch(batch, { level: 'aggregation', purpose: 'research' });
        for (const item of anonymized) {
          if (!first) res.write(',\n');
          res.write('    ' + JSON.stringify(item));
          first = false;
        }
        processed += batch.length;
        batch = [];
        updateJobProgress(jobId, { processed });
      }
    }

    // Flush the final partial batch
    if (batch.length > 0) {
      const anonymized = anonymizeBatch(batch, { level: 'aggregation', purpose: 'research' });
      for (const item of anonymized) {
        if (!first) res.write(',\n');
        res.write('    ' + JSON.stringify(item));
        first = false;
      }
      processed += batch.length;
    }

    throwIfAborted(abortSignal);
    res.write('\n  ]\n}');
    await options.onBeforeEnd?.({ recordCount: processed });
    updateJobProgress(jobId, { processed: totalRecords, status: 'completed' });
    res.end();
  } catch (error) {
    handleExportError(error, res, jobId, 'Research export');
  } finally {
    cleanup();
    try {
      if (cursor && typeof cursor.close === 'function') await cursor.close();
    } catch {
      // ignore cleanup errors
    }
  }
}
