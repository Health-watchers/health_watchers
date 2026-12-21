import { webConfig } from './config';

// API Configuration — derived from lib/config.ts (single source of truth)
export const API_CONFIG = {
  // Use v2 as the default for new features
  V2_BASE_URL: webConfig.api.v2BaseUrl,
  // Keep v1 for backward compatibility during migration
  V1_BASE_URL: webConfig.api.v1BaseUrl,

  // Default to v2 for new implementations
  DEFAULT_BASE_URL: webConfig.api.v2BaseUrl,

  // Socket.IO configuration
  SOCKET_URL: webConfig.api.url,
  SOCKET_OPTIONS: {
    transports: ['websocket', 'polling'],
    upgrade: true,
    rememberUpgrade: true,
  },
};

// Helper function to get versioned API URL
export function getApiUrl(version: 'v1' | 'v2' = 'v2', endpoint: string = ''): string {
  const baseUrl = version === 'v1' ? API_CONFIG.V1_BASE_URL : API_CONFIG.V2_BASE_URL;
  return endpoint ? `${baseUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}` : baseUrl;
}

// API version headers
export const API_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
};

// Enhanced fetch wrapper with version support
export async function fetchWithVersion(
  endpoint: string,
  options: RequestInit = {},
  version: 'v1' | 'v2' = 'v2'
): Promise<Response> {
  const url = getApiUrl(version, endpoint);

  const defaultHeaders = {
    ...API_HEADERS,
    ...options.headers,
  };

  return fetch(url, {
    ...options,
    headers: defaultHeaders,
  });
}
