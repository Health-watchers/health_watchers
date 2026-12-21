import { Response } from 'express';
import { getJobProgress, BatchProgress } from '@api/services/batch-queue';
import { logger } from '@api/utils/logger';

interface ProgressEvent {
  jobId: string;
  type: 'progress' | 'completed' | 'failed';
  data: BatchProgress;
  timestamp: number;
}

interface JobProgressLookup {
  clinicId?: string | null;
}

/**
 * Builds a composite tenant+job key so subscriptions and intervals for the
 * same jobId in different clinics can never collide or cross-broadcast.
 * Returns null when tenant context is missing or malformed (fail closed).
 */
function buildTenantJobKey(clinicId: string | null | undefined, jobId: string): string | null {
  if (typeof clinicId !== 'string' || typeof jobId !== 'string') return null;
  const trimmedClinicId = clinicId.trim();
  const trimmedJobId = jobId.trim();
  if (!trimmedClinicId || !trimmedJobId) return null;
  // JSON-encode the tuple to avoid delimiter ambiguity between tenant and job ids.
  return JSON.stringify([trimmedClinicId, trimmedJobId]);
}

class ProgressTracker {
  private clients: Map<string, Set<Response>> = new Map();
  private intervals: Map<string, NodeJS.Timeout> = new Map();
  private cleanupTimers: Map<string, NodeJS.Timeout> = new Map();

  subscribe(clinicId: string, jobId: string, res: Response): void {
    const key = buildTenantJobKey(clinicId, jobId);
    if (!key) {
      // Fail closed: reject subscriptions without valid tenant context.
      if (!res.headersSent) {
        res.status(400).json({ error: 'Missing or invalid tenant context' });
      } else {
        res.end();
      }
      return;
    }

    if (!this.clients.has(key)) {
      this.clients.set(key, new Set());
    }
    this.clients.get(key)!.add(res);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });

    res.write('data: {"type":"connected"}\n\n');

    if (!this.intervals.has(key)) {
      const interval = setInterval(() => {
        this.broadcastProgress(clinicId, jobId);
      }, 1000);
      this.intervals.set(key, interval);
    }

    const handleDisconnect = (): void => {
      this.unsubscribe(jobId, res);
    };

    res.on('close', handleDisconnect);
    res.on('aborted', handleDisconnect);
    res.on('error', handleDisconnect);
  }

  unsubscribe(clinicId: string, jobId: string, res: Response): void {
    const key = buildTenantJobKey(clinicId, jobId);
    if (!key) return;

    const clients = this.clients.get(key);
    if (clients) {
      clients.delete(res);
      if (clients.size === 0) {
        this.clients.delete(key);
        const interval = this.intervals.get(key);
        if (interval) {
          clearInterval(interval);
          this.intervals.delete(key);
        }
        const cleanupTimer = this.cleanupTimers.get(jobId);
        if (cleanupTimer) {
          clearTimeout(cleanupTimer);
          this.cleanupTimers.delete(jobId);
        }
      }
    }
  }

  cancelJob(jobId: string): void {
    this.cleanup(jobId);
    logger.info('Report job cancelled; progress tracking cleaned up');
  }

  broadcastProgress(jobId: string): void {
    const progress = getJobProgress(jobId);
    if (!progress) return;

    const clients = this.clients.get(key);
    if (!clients || clients.size === 0) return;

    const progress = getJobProgress(jobId) as (BatchProgress & JobProgressLookup) | undefined;
    if (!progress) return;

    // Only emit progress that belongs to the requesting clinic tenant.
    if (typeof progress.clinicId === 'string' && progress.clinicId.trim() !== clinicId.trim()) {
      return;
    }

    const event: ProgressEvent = {
      jobId,
      type:
        progress.status === 'completed'
          ? 'completed'
          : progress.status === 'failed'
            ? 'failed'
            : 'progress',
      data: progress,
      timestamp: Date.now(),
    };

    const message = `data: ${JSON.stringify(event)}\n\n`;

    for (const client of clients) {
      try {
        client.write(message);
      } catch (error) {
        this.unsubscribe(clinicId, jobId, client);
      }
    }

    if (progress.status === 'completed' || progress.status === 'failed') {
      if (!this.cleanupTimers.has(jobId)) {
        const timer = setTimeout(() => {
          this.cleanupTimers.delete(jobId);
          this.cleanup(jobId);
        }, 5000);
        this.cleanupTimers.set(jobId, timer);
      }
    }
  }

  private cleanup(clinicId: string, jobId: string): void {
    const key = buildTenantJobKey(clinicId, jobId);
    if (!key) return;

    const clients = this.clients.get(key);
    if (clients) {
      for (const client of clients) {
        try {
          client.end();
        } catch (error) {
          // Ignore errors while closing already-terminated clients
        }
      }
    }
    this.clients.delete(key);

    const interval = this.intervals.get(key);
    if (interval) {
      clearInterval(interval);
      this.intervals.delete(key);
    }

    const cleanupTimer = this.cleanupTimers.get(jobId);
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      this.cleanupTimers.delete(jobId);
    }
  }
}

export const progressTracker = new ProgressTracker();

export function streamProgress(clinicId: string, jobId: string, res: Response): void {
  progressTracker.subscribe(clinicId, jobId, res);
}

export function cancelProgressTracking(jobId: string): void {
  progressTracker.cancelJob(jobId);
}
