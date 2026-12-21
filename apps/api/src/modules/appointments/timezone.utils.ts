import mongoose from 'mongoose';
import { ClinicSettingsModel } from '../clinics/clinic-settings.model';

export interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateKey: string;
  dayOfWeek: number;
  minutesOfDay: number;
}

export interface ZonedConversionResult {
  utc: Date;
  nonexistent: boolean;
  ambiguous: boolean;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the clinic's configured IANA timezone, falling back to 'UTC'.
 * Avoids Mongoose query buffering when disconnected from MongoDB in unit tests.
 */
export async function resolveClinicTimeZone(clinicId?: string): Promise<string> {
  if (!clinicId || !ClinicSettingsModel?.findOne) {
    return 'UTC';
  }
  const dbReady = ClinicSettingsModel.db?.readyState ?? mongoose.connection.readyState;
  const isMocked =
    typeof (ClinicSettingsModel.findOne as { mock?: unknown }).mock !== 'undefined';
  if (!isMocked && dbReady !== 1) {
    return 'UTC';
  }

  try {
    const settings = await ClinicSettingsModel.findOne({ clinicId })
      .select('timezone')
      .lean<{ timezone?: string }>();
    const tz = settings?.timezone;
    return tz && isValidIanaTimeZone(tz) ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Extract wall-clock calendar and time components for an instant in an IANA timezone.
 */
export function getWallClockInTimeZone(date: Date, timeZone = 'UTC'): WallClockParts {
  const tz = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
  const parts = getPartsFormatter(tz).formatToParts(date);

  const values: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      values[part.type] = Number(part.value);
    }
  }

  const year = values.year ?? date.getUTCFullYear();
  const month = values.month ?? date.getUTCMonth() + 1;
  const day = values.day ?? date.getUTCDate();
  const rawHour = values.hour ?? date.getUTCHours();
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = values.minute ?? date.getUTCMinutes();
  const second = values.second ?? date.getUTCSeconds();

  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateKey,
    dayOfWeek,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Compute the UTC offset (in milliseconds) of `timeZone` at instant `date`.
 * Positive for zones east of UTC (e.g. +3600000 for UTC+1).
 */
export function getTimeZoneOffsetMs(date: Date, timeZone = 'UTC'): number {
  const wall = getWallClockInTimeZone(date, timeZone);
  const asUtcMs = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second
  );
  const truncatedInstantMs = Math.floor(date.getTime() / 1000) * 1000;
  return asUtcMs - truncatedInstantMs;
}

function parseDateAndTime(dateStr: string, timeStr: string) {
  const dateParts = dateStr.split('-').map(Number);
  const timeParts = timeStr.split(':').map(Number);
  if (dateParts.length !== 3 || dateParts.some((n) => !Number.isInteger(n))) {
    throw new Error(`Invalid date string: ${dateStr}`);
  }
  const [year, month, day] = dateParts as [number, number, number];
  const hour = timeParts[0] ?? 0;
  const minute = timeParts[1] ?? 0;
  const second = timeParts[2] ?? 0;
  return { year, month, day, hour, minute, second };
}

function matchesWallClock(
  instant: Date,
  timeZone: string,
  expected: { year: number; month: number; day: number; hour: number; minute: number }
): boolean {
  const w = getWallClockInTimeZone(instant, timeZone);
  return (
    w.year === expected.year &&
    w.month === expected.month &&
    w.day === expected.day &&
    w.hour === expected.hour &&
    w.minute === expected.minute
  );
}

/**
 * Convert a wall-clock date + time in an IANA timezone to a UTC Date.
 * - Across spring-forward gaps (nonexistent local times), resolves forward to the
 *   shifted post-transition instant and sets `nonexistent: true`.
 * - Across fall-back overlaps (ambiguous local times), deterministically selects
 *   the earlier occurrence and sets `ambiguous: true`.
 */
export function zonedWallClockToUtc(
  dateStr: string,
  timeStr: string,
  timeZone = 'UTC'
): ZonedConversionResult {
  const tz = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
  const { year, month, day, hour, minute, second } = parseDateAndTime(dateStr, timeStr);
  const guessMs = Date.UTC(year, month - 1, day, hour, minute, second);

  const offset1 = getTimeZoneOffsetMs(new Date(guessMs), tz);
  const cand1Ms = guessMs - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(cand1Ms), tz);
  const cand2Ms = guessMs - offset2;

  const expected = { year, month, day, hour, minute };
  const cand1 = new Date(cand1Ms);
  const cand2 = new Date(cand2Ms);
  const cand1Matches = matchesWallClock(cand1, tz, expected);
  const cand2Matches = matchesWallClock(cand2, tz, expected);

  if (!cand1Matches && !cand2Matches) {
    // Nonexistent wall-clock time inside a DST spring-forward gap:
    // cand1 uses the pre-gap offset, advancing past the skipped hour.
    return { utc: cand1, nonexistent: true, ambiguous: false };
  }

  let earlier = cand1Matches && cand2Matches ? (cand1Ms <= cand2Ms ? cand1 : cand2) : cand2Matches ? cand2 : cand1;

  // Check +-60m (and +-30m for unusual half-hour DST zones) to detect fall-back ambiguity
  let ambiguous = false;
  for (const deltaMs of [-3600_000, 3600_000, -1800_000, 1800_000]) {
    const probe = new Date(earlier.getTime() + deltaMs);
    if (matchesWallClock(probe, tz, expected)) {
      ambiguous = true;
      if (probe.getTime() < earlier.getTime()) {
        earlier = probe;
      }
    }
  }

  return { utc: earlier, nonexistent: false, ambiguous };
}

function addDaysToDateKey(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = String(dt.getUTCFullYear()).padStart(4, '0');
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Return exact UTC bounds for a calendar day in `timeZone`.
 * Spans 23h on spring-forward days, 25h on fall-back days, and 24h normally.
 */
export function getClinicDayBoundsUtc(
  dateStr: string,
  timeZone = 'UTC'
): { start: Date; end: Date; nextDayStart: Date } {
  const start = zonedWallClockToUtc(dateStr, '00:00:00', timeZone).utc;
  const nextDayStr = addDaysToDateKey(dateStr, 1);
  const nextDayStart = zonedWallClockToUtc(nextDayStr, '00:00:00', timeZone).utc;
  const end = new Date(nextDayStart.getTime() - 1);
  return { start, end, nextDayStart };
}

/**
 * Generate fixed-duration UTC slot intervals spanning [startHour:00, endHour:00)
 * in `timeZone` on `dateStr` without drifting across DST transitions.
 */
export function generateDaySlotsInTimeZone(
  dateStr: string,
  timeZone = 'UTC',
  startHour = 8,
  endHour = 17,
  slotMinutes = 30
): Array<{ start: Date; end: Date; localTime: string }> {
  const startStr = `${String(startHour).padStart(2, '0')}:00:00`;
  const endStr =
    endHour >= 24
      ? '00:00:00'
      : `${String(endHour).padStart(2, '0')}:00:00`;
  const endDateStr = endHour >= 24 ? addDaysToDateKey(dateStr, 1) : dateStr;

  const rangeStart = zonedWallClockToUtc(dateStr, startStr, timeZone).utc;
  const rangeEnd = zonedWallClockToUtc(endDateStr, endStr, timeZone).utc;

  const stepMs = slotMinutes * 60_000;
  const slots: Array<{ start: Date; end: Date; localTime: string }> = [];

  for (let t = rangeStart.getTime(); t + stepMs <= rangeEnd.getTime(); t += stepMs) {
    const start = new Date(t);
    const end = new Date(t + stepMs);
    const wall = getWallClockInTimeZone(start, timeZone);
    const localTime = `${String(wall.hour).padStart(2, '0')}:${String(wall.minute).padStart(2, '0')}`;
    slots.push({ start, end, localTime });
  }

  return slots;
}

/**
 * Compare two appointment timestamps by UTC epoch instant, avoiding string/local-TZ drift.
 */
export function compareAppointmentInstants(a: Date | string, b: Date | string): number {
  const msA = a instanceof Date ? a.getTime() : new Date(a).getTime();
  const msB = b instanceof Date ? b.getTime() : new Date(b).getTime();
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) {
    throw new Error('Invalid appointment timestamp for comparison');
  }
  return msA - msB;
}

/**
 * Format an appointment timestamp in the clinic's IANA timezone (with zone abbreviation)
 * rather than relying on the Node process's local timezone.
 */
export function formatAppointmentTimeInZone(
  date: Date | string,
  timeZone = 'UTC',
  locale = 'en-US'
): string {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return '';
  const tz = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZoneName: 'short',
  }).format(d);
}
