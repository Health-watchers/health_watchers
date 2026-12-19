import { Response } from 'express';
import { getJobProgress, BatchProgress } from '@api/services/batch-queue';
import { logger } from '@api/utils/logger';

interface ProgressEvent {
  jobId: string;
  type: 'progress' | 'completed' | 'failed';
  data: BatchProgress;
  timestamp: number;
}

class ProgressTracker {
  private clients: Map<string, Set<Response>> = new Map();
  private intervals: Map<string, NodeJS.Timeout> = new Map();
  private cleanupTimers: Map<string, NodeJS.Timeout> = new Map();

  subscribe(jobId: string, res: Response): void {
    if (!this.clients.has(jobId)) {
      this.clients.set(jobId, new Set());
    }
    this.clients.get(jobId)!.add(res);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });

    res.write('data: {"type":"connected"}\n\n');

    if (!this.intervals.has(jobId)) {
      const interval = setInterval(() => {
        this.broadcastProgress(jobId);
      }, 1000);
      this.intervals.set(jobId, interval);
    }

    const handleDisconnect = (): void => {
      this.unsubscribe(jobId, res);
    };

    res.on('close', handleDisconnect);
    res.on('aborted', handleDisconnect);
    res.on('error', handleDisconnect);
  }

  unsubscribe(jobId: string, res: Response): void {
    const clients = this.clients.get(jobId);
    if (clients) {
      clients.delete(res);
      if (clients.size === 0) {
        this.clients.delete(jobId);
        const interval = this.intervals.get(jobId);
        if (interval) {
          clearInterval(interval);
          this.intervals.delete(jobId);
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

    const clients = this.clients.get(jobId);
    if (!clients || clients.size === 0) return;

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
        this.unsubscribe(jobId, client);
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

  private cleanup(jobId: string): void {
    const clients = this.clients.get(jobId);
    if (clients) {
      for (const client of clients) {
        try {
          client.end();
        } catch (error) {
          // Ignore errors while closing already-terminated clients
        }
      }
    }
    this.clients.delete(jobId);

    const interval = this.intervals.get(jobId);
    if (interval) {
      clearInterval(interval);
      this.intervals.delete(jobId);
    }

    const cleanupTimer = this.cleanupTimers.get(jobId);
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      this.cleanupTimers.delete(jobId);
    }
  }
}

export const progressTracker = new ProgressTracker();

export function streamProgress(jobId: string, res: Response): void {
  progressTracker.subscribe(jobId, res);
}

export function cancelProgressTracking(jobId: string): void {
  progressTracker.cancelJob(jobId);
}
