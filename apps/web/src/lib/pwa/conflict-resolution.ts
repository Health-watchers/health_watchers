/**
 * Offline sync conflict detection, minimization, and encrypted IndexedDB storage.
 *
 * HIPAA Security Rule § 164.312(a)(2)(iv):
 * - No PHI is ever written to localStorage.
 * - Conflicts are minimized to record IDs and changed fields only.
 * - Stored in IndexedDB encrypted with AES-256-GCM using a per-session,
 *   non-extractable WebCrypto key held exclusively in memory.
 * - Records expire after CONFLICT_TTL_MS and are purged on logout or idle timeout.
 */

export interface ConflictData {
  id: string;
  local: unknown;
  remote: unknown;
  timestamp: number;
  resolved?: boolean;
  /** Field names that differ between local and remote versions */
  changedFields?: string[];
}

export type ConflictStrategy = 'local' | 'remote' | 'merge' | 'manual';

interface EncryptedConflictRecord {
  id: string;
  iv: number[];
  ciphertext: number[];
  timestamp: number;
  expiresAt: number;
}

const CONFLICTS_DB_NAME = 'HealthWatchersConflicts';
const CONFLICTS_DB_VERSION = 1;
const CONFLICTS_STORE_NAME = 'conflicts';
const LEGACY_LOCALSTORAGE_KEY = '_conflicts';

/** Maximum lifetime of a stored conflict record (24 hours). */
export const CONFLICT_TTL_MS = 24 * 60 * 60 * 1000;

let dbInstance: IDBDatabase | null = null;
let sessionKeyPromise: Promise<CryptoKey> | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Minimize a conflict payload so only record identifiers and changed fields
 * are retained, avoiding storage of full PHI records.
 */
export function minimizeConflict(conflict: ConflictData): ConflictData {
  if (!isPlainObject(conflict.local) || !isPlainObject(conflict.remote)) {
    return {
      id: conflict.id,
      local: conflict.local,
      remote: conflict.remote,
      timestamp: conflict.timestamp,
      ...(conflict.resolved !== undefined ? { resolved: conflict.resolved } : {}),
    };
  }

  const allKeys = new Set([...Object.keys(conflict.local), ...Object.keys(conflict.remote)]);
  const minimalLocal: Record<string, unknown> = {};
  const minimalRemote: Record<string, unknown> = {};
  const changedFields: string[] = [];

  for (const key of allKeys) {
    const localVal = conflict.local[key];
    const remoteVal = conflict.remote[key];

    if (key === 'id' || key === '_id') {
      if (localVal !== undefined) minimalLocal[key] = localVal;
      if (remoteVal !== undefined) minimalRemote[key] = remoteVal;
      continue;
    }

    if (JSON.stringify(localVal) !== JSON.stringify(remoteVal)) {
      changedFields.push(key);
      if (localVal !== undefined) minimalLocal[key] = localVal;
      if (remoteVal !== undefined) minimalRemote[key] = remoteVal;
    }
  }

  return {
    id: conflict.id,
    local: minimalLocal,
    remote: minimalRemote,
    timestamp: conflict.timestamp,
    changedFields,
    ...(conflict.resolved !== undefined ? { resolved: conflict.resolved } : {}),
  };
}

/**
 * Return or generate the per-session non-extractable AES-256-GCM key.
 * The key lives only in memory and is discarded on logout, idle timeout, or tab close.
 */
async function getSessionKey(): Promise<CryptoKey> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('WebCrypto API is unavailable; refusing to store conflicts unencrypted.');
  }

  if (!sessionKeyPromise) {
    sessionKeyPromise = crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false, // non-extractable
      ['encrypt', 'decrypt']
    );
  }

  return sessionKeyPromise;
}

async function encryptPayload(conflict: ConflictData): Promise<EncryptedConflictRecord> {
  const key = await getSessionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(conflict));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);

  return {
    id: conflict.id,
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(encrypted)),
    timestamp: conflict.timestamp,
    expiresAt: conflict.timestamp + CONFLICT_TTL_MS,
  };
}

async function decryptPayload(record: EncryptedConflictRecord): Promise<ConflictData | null> {
  if (Date.now() > record.expiresAt) {
    return null;
  }

  try {
    const key = await getSessionKey();
    const iv = new Uint8Array(record.iv);
    const ciphertext = new Uint8Array(record.ciphertext);
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    const json = new TextDecoder().decode(decrypted);
    return JSON.parse(json) as ConflictData;
  } catch {
    // Ciphertext was encrypted with a previous session's in-memory key — cannot be decrypted.
    return null;
  }
}

async function openConflictsDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is unavailable.');
  }

  if (dbInstance) {
    return dbInstance;
  }

  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(CONFLICTS_DB_NAME, CONFLICTS_DB_VERSION);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      dbInstance = request.result;
      dbInstance.onclose = () => {
        dbInstance = null;
      };
      resolve(dbInstance);
    };

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(CONFLICTS_STORE_NAME)) {
        db.createObjectStore(CONFLICTS_STORE_NAME, { keyPath: 'id' });
      }
    };
  });
}

function purgeLegacyLocalStorage(): void {
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(LEGACY_LOCALSTORAGE_KEY);
    } catch {
      // Ignore storage access errors (e.g. private browsing restrictions)
    }
  }
}

async function deleteConflictById(db: IDBDatabase, id: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction([CONFLICTS_STORE_NAME], 'readwrite');
    const store = transaction.objectStore(CONFLICTS_STORE_NAME);
    const request = store.delete(id);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

export async function detectConflict(localData: unknown, remoteData: unknown): Promise<boolean> {
  if (JSON.stringify(localData) === JSON.stringify(remoteData)) {
    return false;
  }

  return true;
}

export function resolveConflict(conflict: ConflictData, strategy: ConflictStrategy): unknown {
  switch (strategy) {
    case 'local':
      return conflict.local;
    case 'remote':
      return conflict.remote;
    case 'merge':
      return mergeObjects(conflict.local, conflict.remote);
    case 'manual':
      return null;
    default:
      return conflict.remote;
  }
}

function mergeObjects(local: unknown, remote: unknown): unknown {
  if (!isPlainObject(local) || !isPlainObject(remote)) {
    return remote;
  }

  const merged: Record<string, unknown> = { ...remote };
  for (const key of Object.keys(local)) {
    if (key in remote) {
      if (isPlainObject(local[key]) && isPlainObject(remote[key])) {
        merged[key] = mergeObjects(local[key], remote[key]);
      } else if (local[key] !== remote[key]) {
        merged[key] = remote[key];
      }
    } else {
      merged[key] = local[key];
    }
  }

  return merged;
}

/**
 * Store a minimized sync conflict in IndexedDB, encrypted with the per-session
 * non-extractable AES-256-GCM key. Never writes to localStorage.
 */
export async function storeConflict(conflict: ConflictData): Promise<void> {
  purgeLegacyLocalStorage();
  const minimized = minimizeConflict(conflict);
  const encryptedRecord = await encryptPayload(minimized);
  const db = await openConflictsDb();

  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction([CONFLICTS_STORE_NAME], 'readwrite');
    const store = transaction.objectStore(CONFLICTS_STORE_NAME);
    const request = store.put(encryptedRecord);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

/**
 * Retrieve and decrypt all unresolved, non-expired conflicts for the current session.
 * Expired records or records from a previous session (undecryptable) are automatically purged.
 */
export async function getConflicts(): Promise<ConflictData[]> {
  purgeLegacyLocalStorage();

  if (typeof indexedDB === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) {
    return [];
  }

  const db = await openConflictsDb();
  const records = await new Promise<EncryptedConflictRecord[]>((resolve, reject) => {
    const transaction = db.transaction([CONFLICTS_STORE_NAME], 'readonly');
    const store = transaction.objectStore(CONFLICTS_STORE_NAME);
    const request = store.getAll();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result as EncryptedConflictRecord[]);
  });

  const activeConflicts: ConflictData[] = [];
  const staleIds: string[] = [];

  for (const record of records) {
    const decrypted = await decryptPayload(record);
    if (!decrypted || decrypted.resolved) {
      staleIds.push(record.id);
    } else {
      activeConflicts.push(decrypted);
    }
  }

  if (staleIds.length > 0) {
    await Promise.allSettled(staleIds.map((id) => deleteConflictById(db, id)));
  }

  return activeConflicts;
}

/**
 * Mark a conflict as resolved and purge it from encrypted IndexedDB storage
 * so resolved PHI does not linger on the device.
 */
export async function resolveConflictManual(
  conflictId: string,
  _resolvedData: unknown
): Promise<void> {
  purgeLegacyLocalStorage();

  if (typeof indexedDB === 'undefined') {
    return;
  }

  const db = await openConflictsDb();
  await deleteConflictById(db, conflictId);
}

/**
 * Clear all stored conflicts, purge any legacy localStorage key, and discard
 * the in-memory WebCrypto session key. Called on logout and idle timeout.
 */
export async function clearConflicts(): Promise<void> {
  sessionKeyPromise = null;
  purgeLegacyLocalStorage();

  if (typeof indexedDB === 'undefined') {
    return;
  }

  try {
    const db = await openConflictsDb();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([CONFLICTS_STORE_NAME], 'readwrite');
      const store = transaction.objectStore(CONFLICTS_STORE_NAME);
      const request = store.clear();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  } catch {
    // Best-effort cleanup during logout / idle timeout
  }
}

/**
 * Reset internal module handles (for tests).
 * @internal
 */
export function _resetConflictStorageForTests(): void {
  sessionKeyPromise = null;
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
