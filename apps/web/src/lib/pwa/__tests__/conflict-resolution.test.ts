import { webcrypto } from 'crypto';
import {
  CONFLICT_TTL_MS,
  _resetConflictStorageForTests,
  clearConflicts,
  getConflicts,
  minimizeConflict,
  resolveConflictManual,
  storeConflict,
  type ConflictData,
} from '../conflict-resolution';

// Minimal in-memory IndexedDB mock for unit testing without external packages
function createMockIndexedDB() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req: Partial<IDBRequest<T>> = {};
    queueMicrotask(() => {
      try {
        (req as { result: T }).result = executor();
        req.onsuccess?.({ target: req } as unknown as Event);
      } catch (err) {
        (req as { error: unknown }).error = err;
        req.onerror?.({ target: req } as unknown as Event);
      }
    });
    return req as IDBRequest<T>;
  }

  return {
    open(name: string) {
      const req: Partial<IDBOpenDBRequest> = {};
      queueMicrotask(() => {
        let stores = databases.get(name);
        const isNew = !stores;
        if (!stores) {
          stores = new Map();
          databases.set(name, stores);
        }

        const db = {
          objectStoreNames: {
            contains: (storeName: string) => stores!.has(storeName),
          },
          createObjectStore: (storeName: string) => {
            if (!stores!.has(storeName)) {
              stores!.set(storeName, new Map());
            }
            return {} as IDBObjectStore;
          },
          transaction: (storeNames: string[]) => ({
            objectStore: (storeName: string) => {
              const target = storeNames.includes(storeName) ? stores!.get(storeName) : undefined;
              const map = target ?? new Map<string, unknown>();
              return {
                put: (value: { id: string }) =>
                  makeRequest(() => {
                    map.set(value.id, structuredClone(value));
                    return value.id;
                  }),
                getAll: () =>
                  makeRequest(() => Array.from(map.values()).map((v) => structuredClone(v))),
                delete: (id: string) =>
                  makeRequest(() => {
                    map.delete(id);
                    return undefined;
                  }),
                clear: () =>
                  makeRequest(() => {
                    map.clear();
                    return undefined;
                  }),
              };
            },
          }),
          close: () => {},
          onclose: null as (() => void) | null,
        } as unknown as IDBDatabase;

        (req as { result: IDBDatabase }).result = db;
        if (isNew && req.onupgradeneeded) {
          req.onupgradeneeded({ target: req } as unknown as IDBVersionChangeEvent);
        }
        req.onsuccess?.({ target: req } as unknown as Event);
      });
      return req as IDBOpenDBRequest;
    },
    _dump(dbName: string, storeName: string) {
      return Array.from(databases.get(dbName)?.get(storeName)?.values() ?? []);
    },
  };
}

describe('conflict-resolution (encrypted IndexedDB storage)', () => {
  let mockIdb: ReturnType<typeof createMockIndexedDB>;

  beforeEach(() => {
    _resetConflictStorageForTests();
    mockIdb = createMockIndexedDB();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: mockIdb,
      configurable: true,
      writable: true,
    });
    if (!globalThis.crypto?.subtle) {
      Object.defineProperty(globalThis, 'crypto', {
        value: webcrypto,
        configurable: true,
        writable: true,
      });
    }
    localStorage.clear();
  });

  afterEach(async () => {
    await clearConflicts();
    _resetConflictStorageForTests();
  });

  it('minimizes conflicts to record IDs and changed fields only', () => {
    const fullConflict: ConflictData = {
      id: 'c-1',
      local: {
        _id: 'pat-1',
        firstName: 'Jane',
        lastName: 'Doe',
        ssn: '123-45-6789',
        diagnosis: 'Hypertension',
        bloodPressure: '130/85',
      },
      remote: {
        _id: 'pat-1',
        firstName: 'Jane',
        lastName: 'Doe',
        ssn: '123-45-6789',
        diagnosis: 'Hypertension',
        bloodPressure: '125/80',
      },
      timestamp: Date.now(),
    };

    const minimized = minimizeConflict(fullConflict);
    expect(minimized.changedFields).toEqual(['bloodPressure']);
    expect(minimized.local).toEqual({ _id: 'pat-1', bloodPressure: '130/85' });
    expect(minimized.remote).toEqual({ _id: 'pat-1', bloodPressure: '125/80' });
    expect(JSON.stringify(minimized)).not.toContain('123-45-6789');
    expect(JSON.stringify(minimized)).not.toContain('Hypertension');
  });

  it('stores encrypted conflicts in IndexedDB and never writes to localStorage', async () => {
    const setItemSpy = jest.spyOn(Storage.prototype, 'setItem');

    await storeConflict({
      id: 'c-enc-1',
      local: { _id: 'pat-42', notes: 'Local note PHI' },
      remote: { _id: 'pat-42', notes: 'Server note PHI' },
      timestamp: Date.now(),
    });

    expect(setItemSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem('_conflicts')).toBeNull();

    // Verify raw IndexedDB payload is encrypted (no plaintext PHI)
    const rawRecords = mockIdb._dump('HealthWatchersConflicts', 'conflicts');
    expect(rawRecords).toHaveLength(1);
    expect(JSON.stringify(rawRecords[0])).not.toContain('Local note PHI');
    expect(JSON.stringify(rawRecords[0])).not.toContain('Server note PHI');

    // Verify round-trip decryption within the same session
    const conflicts = await getConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.id).toBe('c-enc-1');
    expect(conflicts[0]?.local).toEqual({ _id: 'pat-42', notes: 'Local note PHI' });
    expect(conflicts[0]?.changedFields).toEqual(['notes']);

    setItemSpy.mockRestore();
  });

  it('purges conflicts when resolved manually', async () => {
    await storeConflict({
      id: 'c-resolve-1',
      local: { id: 'enc-1', status: 'completed' },
      remote: { id: 'enc-1', status: 'in_progress' },
      timestamp: Date.now(),
    });

    expect(await getConflicts()).toHaveLength(1);
    await resolveConflictManual('c-resolve-1', { id: 'enc-1', status: 'completed' });
    expect(await getConflicts()).toHaveLength(0);
    expect(mockIdb._dump('HealthWatchersConflicts', 'conflicts')).toHaveLength(0);
  });

  it('clears IndexedDB and discards the in-memory session key on clearConflicts()', async () => {
    await storeConflict({
      id: 'c-clear-1',
      local: { id: 'pat-9', phone: '555-0100' },
      remote: { id: 'pat-9', phone: '555-0199' },
      timestamp: Date.now(),
    });

    await clearConflicts();
    expect(mockIdb._dump('HealthWatchersConflicts', 'conflicts')).toHaveLength(0);
    expect(await getConflicts()).toHaveLength(0);
  });

  it('purges expired conflicts on read', async () => {
    await storeConflict({
      id: 'c-expired-1',
      local: { id: 'pat-old', status: 'a' },
      remote: { id: 'pat-old', status: 'b' },
      timestamp: Date.now() - CONFLICT_TTL_MS - 1_000,
    });

    expect(await getConflicts()).toHaveLength(0);
    expect(mockIdb._dump('HealthWatchersConflicts', 'conflicts')).toHaveLength(0);
  });
});
