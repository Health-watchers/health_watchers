import http from 'k6/http';
import { check, group, sleep } from 'k6';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3001').replace(/\/$/, '');
const PERF_EMAIL = __ENV.PERF_EMAIL || 'doctor@seed.dev';
const PERF_PASSWORD = __ENV.PERF_PASSWORD || 'Seed@1234!';
const TARGET_VUS = Number(__ENV.K6_TARGET_VUS || 200);

export const options = {
  stages: [
    { duration: '2m', target: Math.round(TARGET_VUS * 0.5) },
    { duration: '5m', target: TARGET_VUS },
    { duration: '2m', target: 0 },
  ],
  thresholds: {
    http_req_duration: ['p(95)<1000', 'p(99)<3000'],
    http_req_failed: ['rate<0.05'],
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

  group('Stress - Health Check', () => {
    const res = http.get(`${BASE_URL}/health`);
    check(res, { 'health status is 200': (r) => r.status === 200 });
  });

  sleep(0.5);

  group('Stress - Patient Search', () => {
    const res = http.get(`${BASE_URL}/api/v1/patients/search?q=Alice`, { headers });
    check(res, { 'search status < 500': (r) => r.status < 500 });
  });

  sleep(0.5);

  group('Stress - Encounters List', () => {
    const res = http.get(`${BASE_URL}/api/v1/encounters?limit=20`, { headers });
    check(res, { 'encounters status < 500': (r) => r.status < 500 });
  });

  sleep(0.5);
}
