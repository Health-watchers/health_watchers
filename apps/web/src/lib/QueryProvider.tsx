'use client';

import { QueryClient, QueryClientProvider, type DefaultOptions } from '@tanstack/react-query';
import { useState } from 'react';

/** Freshness window before cached clinical queries are considered stale. */
export const QUERY_STALE_TIME_MS = 30 * 1000; // 30 seconds

/** Retention window for inactive query cache entries in memory. */
export const QUERY_GC_TIME_MS = 5 * 60 * 1000; // 5 minutes

/** Maximum number of automatic retries for transient (5xx / network) failures. */
export const MAX_QUERY_RETRIES = 2;

function extractErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }

  // Matches ApiError and authJson errors (`error.status`).
  if ('status' in error && typeof (error as { status?: unknown }).status === 'number') {
    return (error as { status: number }).status;
  }

  // Matches Axios-style errors (`error.response.status`).
  if (
    'response' in error &&
    typeof (error as { response?: unknown }).response === 'object' &&
    (error as { response?: unknown }).response !== null
  ) {
    const response = (error as { response: { status?: unknown } }).response;
    if (typeof response.status === 'number') {
      return response.status;
    }
  }

  return undefined;
}

/**
 * Shared React Query retry policy.
 *
 * Client errors (4xx — including 401 Unauthorized, 403 Forbidden, and 404 Not Found)
 * are deterministic and must not be retried. Transient 5xx and network failures retry
 * up to `MAX_QUERY_RETRIES` times.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  const status = extractErrorStatus(error);
  if (status !== undefined && status >= 400 && status < 500) {
    return false;
  }
  return failureCount < MAX_QUERY_RETRIES;
}

export const QUERY_CLIENT_DEFAULT_OPTIONS: DefaultOptions = {
  queries: {
    staleTime: QUERY_STALE_TIME_MS,
    gcTime: QUERY_GC_TIME_MS,
    retry: shouldRetryQuery,
    // Avoid unexpected background refetches when clinicians switch tabs/windows.
    refetchOnWindowFocus: false,
  },
};

/**
 * Creates a fresh QueryClient with shared application defaults.
 *
 * Always call this per request/component mount (via `useState`) rather than at
 * module scope so SSR never shares cached PHI across user requests.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: QUERY_CLIENT_DEFAULT_OPTIONS,
  });
}

export function QueryProvider({ children }: { children: React.ReactNode }) {
  // Per-instance client prevents cross-request PHI cache sharing during SSR.
  const [client] = useState(() => createQueryClient());
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
