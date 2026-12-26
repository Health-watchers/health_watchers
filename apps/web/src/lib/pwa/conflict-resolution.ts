/**
 * Offline Sync Conflict Resolution (HIPAA-compliant).
 *
 * Security guarantees (#1857):
 * - NEVER writes PHI or conflict payloads to localStorage.
 * - Stores only minimized conflict metadata (record ID + changed field names)
 *   encrypted at rest in IndexedDB using an in-memory, non-extractable
 *   WebCrypto AES-GCM-256 session key.
 * - Exposes clearConflictStore() to wipe all offline conflict data on logout
 *   and idle timeout.
 */

export interface ConflictData {
  id: string;
  local: any;
  remote: any;
  timestamp: number;
  resolved?: boolean;
}

export interface MinimizedConflictRecord {
  id: string;
  changedFields: string[];
  timestamp: number;
  resolved: boolean;
}

interface EncryptedConflictEntry {
  id: string;
  iv: number[];
  ciphertext: number[];
  timestamp: number;
}

export type ConflictStrategy = 'local' | 'remote' | 'merge' | 'manual';

const DB_NAME = 'hw_offline_conflicts';
const STORE_NAME = 'conflicts';
const DB_VERSION = 1;

/** Ephemeral per-session AES-GCM key held strictly in memory (non-extractable). */
let sessionKeyPromise: Promise<CryptoKey> | null = null;

function getSessionKey(): Promise<CryptoKey> {
  if (!sessionKeyPromise) {
    sessionKeyPromise = crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  return sessionKeyPromise;
}

function openConflictDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function extractChangedFields(local: any, remote: any): string[] {
  if (!local || !remote || typeof local !== 'object' || typeof remote !== 'object') {
    return ['value'];
  }
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (JSON.stringify(local[key]) !== JSON.stringify(remote[key])) {
      changed.push(key);
    }
  }
  return changed;
}

async function encryptRecord(record: MinimizedConflictRecord): Promise<EncryptedConflictEntry> {
  const key = await getSessionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(record));
  const cipherBuffer = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return {
    id: record.id,
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(cipherBuffer)),
    timestamp: record.timestamp,
  };
}

async function decryptRecord(entry: EncryptedConflictEntry): Promise<MinimizedConflictRecord | null> {
  try {
    const key = await getSessionKey();
    const plainBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(entry.iv) },
      key,
      new Uint8Array(entry.ciphertext)
    );
    return JSON.parse(new TextDecoder().decode(plainBuffer)) as MinimizedConflictRecord;
  } catch {
    // Session key rotated (e.g., new session/logout) — stale ciphertext cannot be decrypted.
    return null;
  }
}

export async function detectConflict(localData: any, remoteData: any): Promise<boolean> {
  return JSON.stringify(localData) !== JSON.stringify(remoteData);
}

export function resolveConflict(conflict: ConflictData, strategy: ConflictStrategy): any {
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

function mergeObjects(local: any, remote: any): any {
  if (typeof local !== 'object' || typeof remote !== 'object') {
    return remote;
  }

  if (Array.isArray(local) || Array.isArray(remote)) {
    return remote;
  }

  const merged = { ...remote };
  for (const key in local) {
    if (key in remote) {
      if (typeof local[key] === 'object' && typeof remote[key] === 'object') {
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

export async function storeConflict(conflict: ConflictData): Promise<void> {
  // Scrub any legacy localStorage key if present
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem('_conflicts');
  }

  const minimized: MinimizedConflictRecord = {
    id: conflict.id,
    changedFields: extractChangedFields(conflict.local, conflict.remote),
    timestamp: conflict.timestamp,
    resolved: Boolean(conflict.resolved),
  };

  const encrypted = await encryptRecord(minimized);
  const db = await openConflictDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(encrypted);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getConflicts(): Promise<MinimizedConflictRecord[]> {
  const db = await openConflictDb();
  const entries = await new Promise<EncryptedConflictEntry[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result as EncryptedConflictEntry[]);
    req.onerror = () => reject(req.error);
  });

  const results: MinimizedConflictRecord[] = [];
  for (const entry of entries) {
    const record = await decryptRecord(entry);
    if (record && !record.resolved) {
      results.push(record);
    }
  }
  return results;
}

export async function resolveConflictManual(conflictId: string, _resolvedData: any): Promise<void> {
  const db = await openConflictDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(conflictId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Clears all offline conflict records from IndexedDB, drops the in-memory
 * encryption key, and removes any legacy localStorage entry.
 * Must be invoked on logout and idle timeout.
 */
export async function clearConflictStore(): Promise<void> {
  sessionKeyPromise = null;

  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem('_conflicts');
  }

  if (typeof indexedDB !== 'undefined') {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  }
}
