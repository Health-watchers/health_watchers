import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Response } from 'express';

vi.mock('../modules/care-plans/progress.service', () => ({
  getJobProgress: vi.fn(),
}));

import { getJobProgress } from '../modules/care-plans/progress.service';
import { ProgressTracker } from './progress-tracker';

const mockedGetJobProgress = vi.mocked(getJobProgress);

interface FakeResponse {
  res: Response;
  writes: string[];
  closed: boolean;
  emitClose: () => void;
  emitError: (err: Error) => void;
}

function createFakeResponse(): FakeResponse {
  const writes: string[] = [];
  const closeListeners: Array<() => void> = [];
  const errorListeners: Array<(err: Error) => void> = [];
  let closed = false;

  const res = {
    writableEnded: false,
    destroyed: false,
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
    write: vi.fn((chunk: string) => {
      writes.push(chunk);
      return true;
    }),
    end: vi.fn(() => {
      closed = true;
      (res as { writableEnded: boolean }).writableEnded = true;
    }),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'close') closeListeners.push(listener as () => void);
      if (event === 'error') errorListeners.push(listener as (err: Error) => void);
      return res;
    }),
    once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'close') closeListeners.push(listener as () => void);
      if (event === 'error') errorListeners.push(listener as (err: Error) => void);
      return res;
    }),
    removeListener: vi.fn(),
    off: vi.fn(),
  } as unknown as Response;

  return {
    res,
    writes,
    get closed() {
      return closed;
    },
    emitClose: () => {
      closed = true;
      for (const listener of closeListeners) listener();
    },
    emitError: (err: Error) => {
      for (const listener of errorListeners) listener(err);
    },
  };
}

function parseEvents(writes: string[]): Array<Record<string, unknown>> {
  return writes
    .join('')
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data:'))
    .map((block) => JSON.parse(block.replace(/^data:\s*/, '')) as Record<string, unknown>);
}

describe('ProgressTracker', () => {
  let tracker: ProgressTracker;

  beforeEach(() => {
    vi.useFakeTimers();
    mockedGetJobProgress.mockReset();
    tracker = new ProgressTracker({ intervalMs: 1000 });
  });

  afterEach(() => {
    tracker.shutdown();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('subscribes and broadcasts progress for a single clinic', async () => {
    mockedGetJobProgress.mockResolvedValue({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      status: 'in_progress',
      completed: 2,
      total: 4,
    });

    const fake = createFakeResponse();
    tracker.subscribe({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      res: fake.res,
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(mockedGetJobProgress).toHaveBeenCalledWith({
      jobId: 'job-1',
      clinicId: 'clinic-a',
    });

    const events = parseEvents(fake.writes);
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]).toMatchObject({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      status: 'in_progress',
      completed: 2,
      total: 4,
    });
  });

  it('never delivers progress for clinic B to a subscriber scoped to clinic A', async () => {
    mockedGetJobProgress.mockImplementation(async ({ jobId, clinicId }) => {
      if (jobId === 'job-b' && clinicId === 'clinic-a') {
        return null;
      }
      if (jobId === 'job-b' && clinicId === 'clinic-b') {
        return {
          jobId: 'job-b',
          clinicId: 'clinic-b',
          status: 'in_progress',
          completed: 1,
          total: 3,
        };
      }
      return null;
    });

    const clinicAResponse = createFakeResponse();
    const clinicBResponse = createFakeResponse();

    tracker.subscribe({
      jobId: 'job-b',
      clinicId: 'clinic-a',
      res: clinicAResponse.res,
    });
    tracker.subscribe({
      jobId: 'job-b',
      clinicId: 'clinic-b',
      res: clinicBResponse.res,
    });

    await vi.advanceTimersByTimeAsync(1000);

    const clinicAEvents = parseEvents(clinicAResponse.writes);
    const clinicBEvents = parseEvents(clinicBResponse.writes);

    expect(clinicAEvents).toHaveLength(0);
    expect(clinicBEvents.length).toBeGreaterThanOrEqual(1);
    expect(clinicBEvents.every((event) => event.clinicId === 'clinic-b')).toBe(true);
  });

  it('supports concurrent subscriptions across clinics without cross-talk', async () => {
    mockedGetJobProgress.mockImplementation(async ({ jobId, clinicId }) => ({
      jobId,
      clinicId,
      status: 'in_progress',
      completed: clinicId === 'clinic-a' ? 1 : 5,
      total: 10,
    }));

    const responseA = createFakeResponse();
    const responseB = createFakeResponse();

    tracker.subscribe({ jobId: 'job-1', clinicId: 'clinic-a', res: responseA.res });
    tracker.subscribe({ jobId: 'job-1', clinicId: 'clinic-b', res: responseB.res });

    await vi.advanceTimersByTimeAsync(1000);

    const eventsA = parseEvents(responseA.writes);
    const eventsB = parseEvents(responseB.writes);

    expect(eventsA.length).toBeGreaterThanOrEqual(1);
    expect(eventsB.length).toBeGreaterThanOrEqual(1);
    expect(eventsA.every((event) => event.clinicId === 'clinic-a')).toBe(true);
    expect(eventsB.every((event) => event.clinicId === 'clinic-b')).toBe(true);
    expect(eventsA[0]).toMatchObject({ completed: 1 });
    expect(eventsB[0]).toMatchObject({ completed: 5 });
  });

  it('fails closed when clinicId is missing and does not broadcast', async () => {
    const fake = createFakeResponse();

    expect(() =>
      tracker.subscribe({
        jobId: 'job-1',
        clinicId: '',
        res: fake.res,
      }),
    ).toThrow();

    await vi.advanceTimersByTimeAsync(2000);

    expect(mockedGetJobProgress).not.toHaveBeenCalled();
    expect(fake.writes).toHaveLength(0);
  });

  it('fails closed when clinicId is undefined and does not broadcast', async () => {
    const fake = createFakeResponse();

    expect(() =>
      tracker.subscribe({
        jobId: 'job-1',
        clinicId: undefined as unknown as string,
        res: fake.res,
      }),
    ).toThrow();

    await vi.advanceTimersByTimeAsync(2000);

    expect(mockedGetJobProgress).not.toHaveBeenCalled();
    expect(fake.writes).toHaveLength(0);
  });

  it('cleans up the polling interval when the client unsubscribes', async () => {
    mockedGetJobProgress.mockResolvedValue({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      status: 'in_progress',
      completed: 1,
      total: 2,
    });

    const fake = createFakeResponse();
    const subscription = tracker.subscribe({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      res: fake.res,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(mockedGetJobProgress).toHaveBeenCalledTimes(1);

    subscription.unsubscribe();

    await vi.advanceTimersByTimeAsync(5000);
    expect(mockedGetJobProgress).toHaveBeenCalledTimes(1);
  });

  it('cleans up the polling interval when the response closes', async () => {
    mockedGetJobProgress.mockResolvedValue({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      status: 'in_progress',
      completed: 1,
      total: 2,
    });

    const fake = createFakeResponse();
    tracker.subscribe({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      res: fake.res,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(mockedGetJobProgress).toHaveBeenCalledTimes(1);

    fake.emitClose();

    await vi.advanceTimersByTimeAsync(5000);
    expect(mockedGetJobProgress).toHaveBeenCalledTimes(1);
  });

  it('cleans up the polling interval when the response errors', async () => {
    mockedGetJobProgress.mockResolvedValue({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      status: 'in_progress',
      completed: 1,
      total: 2,
    });

    const fake = createFakeResponse();
    tracker.subscribe({
      jobId: 'job-1',
      clinicId: 'clinic-a',
      res: fake.res,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(mockedGetJobProgress).toHaveBeenCalledTimes(1);

    fake.emitError(new Error('connection reset'));

    await vi.advanceTimersByTimeAsync(5000);
    expect(mockedGetJobProgress).toHaveBeenCalledTimes(1);
  });

  it('does not broadcast when the job is not found for the scoped clinic', async () => {
    mockedGetJobProgress.mockResolvedValue(null);

    const fake = createFakeResponse();
    tracker.subscribe({
      jobId: 'job-missing',
      clinicId: 'clinic-a',
      res: fake.res,
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(mockedGetJobProgress).toHaveBeenCalledWith({
      jobId: 'job-missing',
      clinicId: 'clinic-a',
    });
    expect(fake.writes).toHaveLength(0);
  });
});