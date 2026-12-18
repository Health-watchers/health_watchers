// Offline form submission and sync utility
import React from 'react';
import { clearConflicts } from './pwa/conflict-resolution';

const OFFLINE_PHI_CACHE_NAMES = ['clinical-data-cache-v1', 'api-cache-v1'] as const;

interface PendingForm {
  id: string;
  url: string;
  method: 'POST' | 'PUT' | 'PATCH';
  headers: Record<string, string>;
  body: string;
  timestamp: number;
  /** Human-readable label shown in SyncQueueStatus, e.g. "Patient Registration" */
  label?: string;
}

export type { PendingForm };

export class OfflineSync {
  private static db: IDBDatabase | null = null;

  static async init() {
    return new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('HealthWatchers', 1);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        this.db = request.result;
        resolve();
      };

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains('pendingForms')) {
          db.createObjectStore('pendingForms', { keyPath: 'id' });
        }
      };
    });
  }

  static async storePendingForm(form: Omit<PendingForm, 'id' | 'timestamp'>) {
    if (!this.db) await this.init();

    return new Promise<void>((resolve, reject) => {
      const transaction = this.db!.transaction(['pendingForms'], 'readwrite');
      const store = transaction.objectStore('pendingForms');
      const request = store.add({
        id: `${Date.now()}-${Math.random()}`,
        ...form,
        timestamp: Date.now(),
      });

      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        // Notify service worker to sync
        if ('serviceWorker' in navigator && 'SyncManager' in window) {
          navigator.serviceWorker.ready.then((registration) => {
            (registration as any).sync.register('form-sync');
          });
        }
        resolve();
      };
    });
  }

  static async getPendingForms(): Promise<PendingForm[]> {
    if (!this.db) await this.init();

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction(['pendingForms'], 'readonly');
      const store = transaction.objectStore('pendingForms');
      const request = store.getAll();

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }

  static async deletePendingForm(id: string) {
    if (!this.db) await this.init();

    return new Promise<void>((resolve, reject) => {
      const transaction = this.db!.transaction(['pendingForms'], 'readwrite');
      const store = transaction.objectStore('pendingForms');
      const request = store.delete(id);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  }

  static async clearAllPendingForms() {
    if (typeof indexedDB === 'undefined') return;
    if (!this.db) await this.init();

    return new Promise<void>((resolve, reject) => {
      const transaction = this.db!.transaction(['pendingForms'], 'readwrite');
      const store = transaction.objectStore('pendingForms');
      const request = store.clear();

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  }
}

/**
 * Clear every client-side offline store that may hold PHI:
 * - IndexedDB pending form queue (`HealthWatchers`)
 * - Encrypted IndexedDB sync conflicts (`HealthWatchersConflicts`) + in-memory WebCrypto key
 * - Legacy `localStorage['_conflicts']` key (if present from older versions)
 * - Service Worker clinical/API Cache Storage entries
 *
 * Safe to invoke during logout and HIPAA idle timeout in any environment (browser, SSR, tests).
 */
export async function clearAllOfflineStores(): Promise<void> {
  const tasks: Promise<unknown>[] = [
    OfflineSync.clearAllPendingForms().catch(() => {}),
    clearConflicts().catch(() => {}),
  ];

  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem('_conflicts');
    } catch {
      // ignore storage errors
    }
  }

  if (typeof caches !== 'undefined') {
    for (const cacheName of OFFLINE_PHI_CACHE_NAMES) {
      tasks.push(caches.delete(cacheName).catch(() => {}));
    }
  }

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_OFFLINE_CACHES' });
    } catch {
      // ignore service worker messaging errors
    }
  }

  await Promise.allSettled(tasks);
}

// Hook for monitoring offline status
export function useOnlineStatus() {
  const [isOnline, setIsOnline] = React.useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  React.useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}

// Hook for listening to service worker messages
export function useServiceWorkerMessage(callback: (data: any) => void) {
  React.useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    const handleMessage = (event: MessageEvent) => {
      callback(event.data);
    };

    navigator.serviceWorker.addEventListener('message', handleMessage);

    return () => {
      navigator.serviceWorker.removeEventListener('message', handleMessage);
    };
  }, [callback]);
}

// Hook for getting pending forms count and sync status
export function usePendingSync() {
  const [pendingCount, setPendingCount] = React.useState(0);
  const [isSyncing, setIsSyncing] = React.useState(false);
  const isOnline = useOnlineStatus();

  React.useEffect(() => {
    const updatePendingCount = async () => {
      try {
        const pending = await OfflineSync.getPendingForms();
        setPendingCount(pending.length);
      } catch {
        // IndexedDB may not be available (SSR / private browsing)
      }
    };

    updatePendingCount();
    const interval = setInterval(updatePendingCount, 1000);

    const handleServiceWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === 'FORM_SYNCED') {
        updatePendingCount();
      }
      if (event.data?.type === 'SYNC_START') {
        setIsSyncing(true);
      }
      if (event.data?.type === 'SYNC_END') {
        setIsSyncing(false);
        updatePendingCount();
      }
    };

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);
      return () => {
        clearInterval(interval);
        navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
      };
    }

    return () => clearInterval(interval);
  }, []);

  return { pendingCount, isSyncing, isOnline };
}
