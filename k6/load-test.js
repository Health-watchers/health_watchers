import http from 'k6/http';
import { check, group, sleep } from 'k6';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3001').replace(/\/$/, '');
const PERF_EMAIL = __ENV.PERF_EMAIL || 'doctor@seed.dev';
const PERF_PASSWORD = __ENV.PERF_PASSWORD || 'Seed@1234!';
const TARGET_VUS = Number(__ENV.K6_TARGET_VUS || 50);

export const options = {
  stages: [
    { duration: '2m', target: TARGET_VUS },
    { duration: '5m', target: TARGET_VUS },
    { duration: '2m', target: 0 },
  ],
  thresholds: {
    http_req_duration: ['p(95)<500', 'p(99)<2000'],
    http_req_failed: ['rate<0.01'],
    'group_duration{group:::Health Check}': ['p(95)<150'],
    'group_duration{group:::Patient List}': ['p(95)<500'],
    'group_duration{group:::Patient Search}': ['p(95)<500'],
  },
};

export function setup() {
  if (__ENV.AUTH_TOKEN) {
    return { token: __ENV.AUTH_TOKEN };
  }

  const res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ email: PERF_EMAIL, password: PERF_PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  let token = '';
  try {
    const body = res.json();
    token = body?.data?.accessToken || body?.accessToken || '';
  } catch {
    token = '';
  }

  return { token };
}

export default function (data) {
  const headers = {
    Authorization: `Bearer ${data?.token || ''}`,
    'Content-Type': 'application/json',
  };

  group('Health Check', () => {
    const healthRes = http.get(`${BASE_URL}/health`);

    check(healthRes, {
      'health status is 200': (r) => r.status === 200,
    });
  });

  sleep(0.5);

  group('Patient List', () => {
    const listRes = http.get(`${BASE_URL}/api/v1/patients?limit=20`, { headers });

    check(listRes, {
      'patient list status is 200': (r) => r.status === 200,
      'patient list response time < 500ms': (r) => r.timings.duration < 500,
    });
  });

  sleep(1);

  group('Patient Search', () => {
    const searchRes = http.get(`${BASE_URL}/api/v1/patients/search?q=Alice&limit=20`, {
      headers,
    });

    check(searchRes, {
      'search status is 200': (r) => r.status === 200,
      'search response time < 500ms': (r) => r.timings.duration < 500,
    });
  });

  sleep(1);

  group('Encounters List', () => {
    const encountersRes = http.get(`${BASE_URL}/api/v1/encounters?limit=20`, { headers });

    check(encountersRes, {
      'encounters list status < 500': (r) => r.status < 500,
      'encounters list response time < 1000ms': (r) => r.timings.duration < 1000,
    });
  });

  sleep(1);
}
