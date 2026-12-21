import { Types } from 'mongoose';
import {
  afterCursorFilter,
  decodeCursor,
  encodeCursor,
  InvalidCursorError,
  NEWEST_FIRST,
} from '@api/utils/cursor';

export { afterCursorFilter, decodeCursor, encodeCursor, InvalidCursorError, NEWEST_FIRST };

export const LAST_NAME_ASC = { lastName: 1, _id: 1 } as const;

const SEARCH_CURSOR_VERSION = 1;

export interface PatientSearchCursorPosition {
  lastName: string;
  id: string;
}

export function encodePatientSearchCursor(position: PatientSearchCursorPosition): string {
  return Buffer.from(
    JSON.stringify({ v: SEARCH_CURSOR_VERSION, k: position.lastName, i: position.id }),
    'utf8'
  ).toString('base64url');
}

export function decodePatientSearchCursor(cursor: string): PatientSearchCursorPosition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }

  const { v, k, i } = (parsed ?? {}) as { v?: unknown; k?: unknown; i?: unknown };
  if (
    v !== SEARCH_CURSOR_VERSION ||
    typeof k !== 'string' ||
    typeof i !== 'string' ||
    !Types.ObjectId.isValid(i) ||
    String(new Types.ObjectId(i)) !== i
  ) {
    throw new InvalidCursorError();
  }

  return { lastName: k, id: i };
}

export function afterPatientSearchCursorFilter(
  position: PatientSearchCursorPosition
): Record<string, unknown> {
  const id = new Types.ObjectId(position.id);
  return {
    $or: [
      { lastName: { $gt: position.lastName } },
      { lastName: position.lastName, _id: { $gt: id } },
    ],
  };
}

/**
 * Safely combine a filtered base query with a keyset cursor filter without
 * overwriting existing `$or`, `_id`, or `createdAt` predicates.
 */
export function combineFilters(
  baseFilter: Record<string, unknown>,
  cursorFilter: Record<string, unknown>
): Record<string, unknown> {
  return { $and: [baseFilter, cursorFilter] };
}
