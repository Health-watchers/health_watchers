import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

function makeRequest(
  pathname: string,
  options: { cookies?: Record<string, string>; headers?: Record<string, string> } = {}
): NextRequest {
  const url = new URL(pathname, 'https://app.healthwatchers.test');
  const req = new NextRequest(url, {
    headers: options.headers,
  });
  if (options.cookies) {
    for (const [k, v] of Object.entries(options.cookies)) {
      req.cookies.set(k, v);
    }
  }
  return req;
}

describe('Next.js middleware consolidation (#1808)', () => {
  it('has only apps/web/src/middleware.ts and no duplicate root middleware.ts', () => {
    const webRoot = path.resolve(__dirname, '../..');
    expect(fs.existsSync(path.join(webRoot, 'src/middleware.ts'))).toBe(true);
    expect(fs.existsSync(path.join(webRoot, 'middleware.ts'))).toBe(false);
  });

  it('redirects an unauthenticated user visiting /patients to /login with returnTo', () => {
    const res = middleware(makeRequest('/patients'));
    expect(res.status).toBe(307);
    const location = res.headers.get('location');
    expect(location).toBe('https://app.healthwatchers.test/login?returnTo=%2Fpatients');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(res.headers.get('x-nonce')).toBeTruthy();
  });

  it('returns 403 Forbidden when a DOCTOR visits /settings', () => {
    const token = makeJwt({ sub: 'doc-1', role: 'DOCTOR', onboardingCompleted: true });
    const res = middleware(makeRequest('/settings', { cookies: { accessToken: token } }));
    expect(res.status).toBe(403);
    expect(res.headers.get('x-middleware-rewrite')).toBe(
      'https://app.healthwatchers.test/forbidden'
    );
  });

  it('allows a CLINIC_ADMIN to visit /settings', () => {
    const token = makeJwt({ sub: 'admin-1', role: 'CLINIC_ADMIN', onboardingCompleted: true });
    const res = middleware(makeRequest('/settings', { cookies: { accessToken: token } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('redirects a portal user visiting staff routes (/patients) to /portal/dashboard', () => {
    const portalToken = makeJwt({ sub: 'patient-1', role: 'PATIENT' });
    const res = middleware(
      makeRequest('/patients', { cookies: { portalAccessToken: portalToken } })
    );
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://app.healthwatchers.test/portal/dashboard');
  });

  it('blocks portal deep-links to admin patterns', () => {
    const portalToken = makeJwt({ sub: 'patient-1', role: 'PATIENT' });
    const res = middleware(
      makeRequest('/portal/users', { cookies: { portalAccessToken: portalToken } })
    );
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://app.healthwatchers.test/portal/dashboard');
  });

  it('sets locale cookie from Accept-Language when cookie is absent', () => {
    const token = makeJwt({ sub: 'doc-1', role: 'DOCTOR', onboardingCompleted: true });
    const res = middleware(
      makeRequest('/patients', {
        cookies: { accessToken: token },
        headers: { 'accept-language': 'fr-FR,fr;q=0.9,en;q=0.8' },
      })
    );
    expect(res.cookies.get('locale')?.value).toBe('fr');
  });
});
