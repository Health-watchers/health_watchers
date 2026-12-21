import fs from 'fs';
import path from 'path';
import { render, screen } from '@testing-library/react';
import { useQueryClient } from '@tanstack/react-query';
import {
  MAX_QUERY_RETRIES,
  QUERY_CLIENT_DEFAULT_OPTIONS,
  QUERY_GC_TIME_MS,
  QUERY_STALE_TIME_MS,
  QueryProvider,
  createQueryClient,
  shouldRetryQuery,
} from '../QueryProvider';
import { ApiError } from '../api';

function collectNonTestSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === '__tests__' ||
        entry.name === '__mocks__' ||
        entry.name === 'node_modules'
      ) {
        continue;
      }
      files.push(...collectNonTestSourceFiles(fullPath));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)
    ) {
      files.push(fullPath);
    }
  }

  return files;
}

describe('QueryProvider', () => {
  it('configures shared staleTime, gcTime, refetchOnWindowFocus, and retry defaults', () => {
    const client = createQueryClient();
    const defaults = client.getDefaultOptions().queries;

    expect(defaults?.staleTime).toBe(30_000);
    expect(defaults?.staleTime).toBe(QUERY_STALE_TIME_MS);
    expect(defaults?.gcTime).toBe(300_000);
    expect(defaults?.gcTime).toBe(QUERY_GC_TIME_MS);
    expect(defaults?.refetchOnWindowFocus).toBe(false);
    expect(defaults?.retry).toBe(shouldRetryQuery);
    expect(QUERY_CLIENT_DEFAULT_OPTIONS.queries?.retry).toBe(shouldRetryQuery);
  });

  describe('shouldRetryQuery', () => {
    it.each([400, 401, 403, 404, 422])(
      'skips retries for %i responses with a top-level status',
      (status) => {
        expect(shouldRetryQuery(0, new ApiError(status, String(status), 'Client error'))).toBe(
          false
        );
        expect(shouldRetryQuery(0, { status })).toBe(false);
      }
    );

    it.each([401, 403, 404])(
      'skips retries for %i responses with an Axios-style response.status',
      (status) => {
        expect(shouldRetryQuery(0, { response: { status } })).toBe(false);
      }
    );

    it.each([500, 502, 503])('retries %i server errors up to MAX_QUERY_RETRIES', (status) => {
      const error = new ApiError(status, String(status), 'Server error');
      expect(shouldRetryQuery(0, error)).toBe(true);
      expect(shouldRetryQuery(1, error)).toBe(true);
      expect(shouldRetryQuery(MAX_QUERY_RETRIES, error)).toBe(false);
    });

    it('retries network errors without an HTTP status up to MAX_QUERY_RETRIES', () => {
      const networkError = new Error('Network request failed');
      expect(shouldRetryQuery(0, networkError)).toBe(true);
      expect(shouldRetryQuery(1, networkError)).toBe(true);
      expect(shouldRetryQuery(MAX_QUERY_RETRIES, networkError)).toBe(false);
      expect(shouldRetryQuery(0, null)).toBe(true);
    });
  });

  it('creates an isolated QueryClient per provider mount so SSR never leaks cached data', () => {
    const clients: ReturnType<typeof useQueryClient>[] = [];

    function Probe({ label }: { label: string }) {
      const qc = useQueryClient();
      clients.push(qc);
      return <span>{label}</span>;
    }

    const first = render(
      <QueryProvider>
        <Probe label="first" />
      </QueryProvider>
    );
    expect(screen.getByText('first')).toBeInTheDocument();

    const [firstClient] = clients;
    expect(firstClient).toBeDefined();
    firstClient?.setQueryData(['patient', 'p1'], { name: 'Confidential PHI' });
    first.unmount();

    render(
      <QueryProvider>
        <Probe label="second" />
      </QueryProvider>
    );
    expect(screen.getByText('second')).toBeInTheDocument();

    const [, secondClient] = clients;
    expect(clients).toHaveLength(2);
    expect(firstClient).not.toBe(secondClient);
    expect(secondClient?.getQueryData(['patient', 'p1'])).toBeUndefined();
  });

  it('keeps only one React Query provider and no module-scope QueryClient singletons', () => {
    const srcRoot = path.resolve(__dirname, '../..');
    const removedProviderPath = path.join(srcRoot, 'lib', 'QueryClientProvider.tsx');
    expect(fs.existsSync(removedProviderPath)).toBe(false);

    const sourceFiles = collectNonTestSourceFiles(srcRoot);
    const moduleScopeQueryClientPattern =
      /^(?:export\s+)?(?:const|let|var)\s+\w+\s*=\s*new\s+QueryClient\s*\(/m;

    for (const filePath of sourceFiles) {
      const contents = fs.readFileSync(filePath, 'utf8');
      expect(contents).not.toMatch(/QueryClientProvider\.tsx|['"]@\/lib\/QueryClientProvider['"]/);
      expect(contents).not.toMatch(moduleScopeQueryClientPattern);
    }
  });
});
