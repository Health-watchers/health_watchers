import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:3001').replace(/\/$/, '');
const PERF_EMAIL = __ENV.PERF_EMAIL || 'doctor@seed.dev';
const PERF_PASSWORD = __ENV.PERF_PASSWORD || 'Seed@1234!';
const TARGET_VUS = Number(__ENV.K6_VUS || 5);
const DURATION = __ENV.K6_DURATION || '30s';

const healthCheckDuration = new Trend('health_check_duration');
const authLoginDuration = new Trend('auth_login_duration');
const patientListDuration = new Trend('patient_list_duration');
const patientsSearchDuration = new Trend('patients_search_duration');

export const options = {
  stages: [
    { duration: '10s', target: TARGET_VUS },
    { duration: DURATION, target: TARGET_VUS },
    { duration: '5s', target: 0 },
  ],
  thresholds: {
    http_req_duration: ['p(95)<500', 'p(99)<2000'],
    http_req_failed: ['rate<0.01'],
    health_check_duration: ['p(95)<100'],
    auth_login_duration: ['p(95)<500'],
    patient_list_duration: ['p(95)<500'],
    patients_search_duration: ['p(95)<500'],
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
  const authHeaders = data?.token
    ? { Authorization: `Bearer ${data.token}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };

  group('Smoke Test - Health Check', () => {
    const healthRes = http.get(`${BASE_URL}/health`);
    healthCheckDuration.add(healthRes.timings.duration);

    check(healthRes, {
      'health status is 200': (r) => r.status === 200,
    });
  });

  sleep(0.5);

  group('Smoke Test - Login', () => {
    const loginRes = http.post(
      `${BASE_URL}/api/v1/auth/login`,
      JSON.stringify({ email: PERF_EMAIL, password: PERF_PASSWORD }),
      { headers: { 'Content-Type': 'application/json' } }
    );
    authLoginDuration.add(loginRes.timings.duration);

    check(loginRes, {
      'login status is 200': (r) => r.status === 200,
      'login response time < 500ms': (r) => r.timings.duration < 500,
    });
  });

  sleep(0.5);

  group('Smoke Test - Patient List', () => {
    const listRes = http.get(`${BASE_URL}/api/v1/patients`, {
      headers: authHeaders,
    });
    patientListDuration.add(listRes.timings.duration);

    check(listRes, {
      'patient list status is 200': (r) => r.status === 200,
      'patient list response time < 500ms': (r) => r.timings.duration < 500,
    });
  });

  sleep(0.5);

  group('Smoke Test - Patient Search', () => {
    const searchRes = http.get(`${BASE_URL}/api/v1/patients/search?q=Alice`, {
      headers: authHeaders,
    });
    patientsSearchDuration.add(searchRes.timings.duration);

    check(searchRes, {
      'search status is 200': (r) => r.status === 200,
      'search response time < 500ms': (r) => r.timings.duration < 500,
    });
  });

  sleep(0.5);
}
