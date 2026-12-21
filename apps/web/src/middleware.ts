import { NextRequest, NextResponse } from 'next/server';
import { locales, enabledLocales, defaultLocale } from '../i18n.config';
import { webConfig } from '@/lib/config';

const STAFF_LOGIN = '/login';
const PORTAL_LOGIN = '/portal/login';
const PORTAL_DASHBOARD = '/portal/dashboard';
const ONBOARDING_PATH = '/onboarding';

const STAFF_PUBLIC = ['/login', '/forgot-password', '/reset-password', '/mfa'];
const PORTAL_PUBLIC = ['/portal/login', '/portal/mfa'];
/** Reachable whether or not the visitor is signed in (e.g. "This wasn't me" alert links, public cert verification). */
const ALWAYS_PUBLIC = ['/not-me', '/verify'];

const ADMIN_PATHS = ['/settings', '/reports', '/users', '/billing'];
const ADMIN_ROLES = ['CLINIC_ADMIN', 'SUPER_ADMIN'];
/** Admin paths that answer non-admins with a 403 Forbidden response instead of redirecting home. */
const FORBIDDEN_ON_DENY = ['/settings'];

const PORTAL_BLOCKED_ADMIN_PATTERNS = [
  '/portal/patients',
  '/portal/encounters/new',
  '/portal/settings/staff',
  '/portal/users',
  '/portal/billing',
  '/portal/reports',
  '/portal/audit-log',
];

const CDN_ORIGIN = process.env.NEXT_PUBLIC_CDN_ORIGIN || 'https://cdn.healthy-stellar.app';

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

function buildCsp(nonce: string): string {
  const apiOrigin = webConfig.api.url ? webConfig.api.url.replace(/\/$/, '') : '';
  const connectSources = [
    `'self'`,
    ...(apiOrigin ? [apiOrigin] : []),
    'https://horizon-testnet.stellar.org',
    'https://horizon.stellar.org',
  ].join(' ');

  const directives = [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' ${CDN_ORIGIN}`,
    `style-src 'self' 'nonce-${nonce}' ${CDN_ORIGIN}`,
    `img-src 'self' data: https: ${CDN_ORIGIN}`,
    `font-src 'self' data: ${CDN_ORIGIN}`,
    `connect-src ${connectSources}`,
    `frame-ancestors 'none'`,
    `report-uri ${apiOrigin ? `${apiOrigin}/api/v1/csp-report` : '/api/v1/csp-report'}`,
  ];

  return directives.join('; ');
}

function resolveLocale(request: NextRequest): { locale: string; hasCookie: boolean } {
  const cookieLocale = request.cookies.get('locale')?.value;
  const acceptLanguage = request.headers.get('accept-language');
  const firstLang = acceptLanguage?.split(',')[0]?.split('-')[0]?.trim();

  const locale =
    enabledLocales.find((l) => l === cookieLocale) ||
    locales.find((l) => l === firstLang) ||
    defaultLocale;

  return { locale, hasCookie: Boolean(cookieLocale) };
}

function applySecurityAndLocale(
  response: NextResponse,
  request: NextRequest,
  csp: string,
  nonce: string
): NextResponse {
  response.headers.set('Content-Security-Policy', csp);
  response.headers.set('x-nonce', nonce);

  const { locale, hasCookie } = resolveLocale(request);
  if (!hasCookie) {
    response.cookies.set('locale', locale, {
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
    });
  }
  return response;
}

function matchesPrefix(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function isStaffPublic(pathname: string): boolean {
  return matchesPrefix(pathname, STAFF_PUBLIC);
}

function isAdminPath(pathname: string): boolean {
  return matchesPrefix(pathname, ADMIN_PATHS);
}

/** Decode JWT payload without verification (verification happens on the API). */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const segment = token.split('.')[1];
    if (!segment) return null;
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(base64)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Returns true when the token is structurally usable: a JWT with a decodable
 * payload that is not expired. Malformed or expired tokens are treated as
 * unauthenticated so we never bounce a user between login and a protected page.
 */
function isUsableToken(token: string | undefined): boolean {
  if (!token) return false;
  const payload = decodeJwtPayload(token);
  if (!payload) return false;
  const exp = payload.exp;
  if (typeof exp === 'number' && exp * 1000 <= Date.now()) {
    return false;
  }
  return true;
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Skip static files and API routes
  if (pathname.startsWith('/_next') || pathname.startsWith('/api') || pathname.includes('.')) {
    return NextResponse.next();
  }

  const nonce = generateNonce();
  const csp = buildCsp(nonce);

  // Forward the nonce and CSP to Server Components via request headers
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const nextWithHeaders = () =>
    applySecurityAndLocale(
      NextResponse.next({ request: { headers: requestHeaders } }),
      request,
      csp,
      nonce
    );

  const redirectWithHeaders = (target: URL) =>
    applySecurityAndLocale(NextResponse.redirect(target), request, csp, nonce);

  if (matchesPrefix(pathname, ALWAYS_PUBLIC)) {
    return nextWithHeaders();
  }

  // ── Portal routes (/portal/*) ─────────────────────────────────────────────
  if (pathname === '/portal' || pathname.startsWith('/portal/')) {
    const isPortalPublic = matchesPrefix(pathname, PORTAL_PUBLIC);
    const portalToken = request.cookies.get('portalAccessToken')?.value;
    const hasValidPortalToken = isUsableToken(portalToken);

    if (!hasValidPortalToken && !isPortalPublic) {
      const loginUrl = new URL(PORTAL_LOGIN, request.url);
      // Store the intended URL so login can redirect back after auth
      loginUrl.searchParams.set('returnTo', pathname);
      return redirectWithHeaders(loginUrl);
    }
    if (hasValidPortalToken && isPortalPublic) {
      // If a returnTo was stored (e.g. deep link), honour it after login
      const returnTo = request.nextUrl.searchParams.get('returnTo');
      const safeReturnTo =
        returnTo && returnTo.startsWith('/portal/') && !matchesPrefix(returnTo, PORTAL_PUBLIC)
          ? returnTo
          : PORTAL_DASHBOARD;
      return redirectWithHeaders(new URL(safeReturnTo, request.url));
    }

    // Portal deep links must not expose staff/admin routes
    if (matchesPrefix(pathname, PORTAL_BLOCKED_ADMIN_PATTERNS)) {
      return redirectWithHeaders(new URL(PORTAL_DASHBOARD, request.url));
    }

    return nextWithHeaders();
  }

  // ── Staff routes ──────────────────────────────────────────────────────────
  const accessToken = request.cookies.get('accessToken')?.value;
  const hasValidAccessToken = isUsableToken(accessToken);
  const portalToken = request.cookies.get('portalAccessToken')?.value;
  const isPublic = isStaffPublic(pathname);

  if (!hasValidAccessToken && !isPublic) {
    // A signed-in portal user attempting to visit staff routes is sent back to the portal
    if (portalToken) {
      return redirectWithHeaders(new URL(PORTAL_DASHBOARD, request.url));
    }
    const loginUrl = new URL(STAFF_LOGIN, request.url);
    loginUrl.searchParams.set('returnTo', pathname);
    return redirectWithHeaders(loginUrl);
  }
  if (hasValidAccessToken && isPublic) {
    return redirectWithHeaders(new URL('/', request.url));
  }

  if (hasValidAccessToken && accessToken) {
    const payload = decodeJwtPayload(accessToken);

    // ── Onboarding guard ────────────────────────────────────────────────────
    // If onboarding is not complete, redirect to /onboarding (except when already there)
    if (pathname !== ONBOARDING_PATH && !pathname.startsWith(`${ONBOARDING_PATH}/`)) {
      const onboardingCompleted = payload?.onboardingCompleted as boolean | undefined;
      // Only enforce for clinic staff (not SUPER_ADMIN who manages all clinics)
      const role = payload?.role as string | undefined;
      if (onboardingCompleted === false && role !== 'SUPER_ADMIN') {
        return redirectWithHeaders(new URL(ONBOARDING_PATH, request.url));
      }
    }

    // ── Admin path guard ────────────────────────────────────────────────────
    if (isAdminPath(pathname)) {
      const role = payload?.role as string | undefined;
      if (!role || !ADMIN_ROLES.includes(role)) {
        if (matchesPrefix(pathname, FORBIDDEN_ON_DENY)) {
          return applySecurityAndLocale(
            NextResponse.rewrite(new URL('/forbidden', request.url), { status: 403 }),
            request,
            csp,
            nonce
          );
        }
        return redirectWithHeaders(new URL('/', request.url));
      }
    }
  }

  return nextWithHeaders();
}

export const config = {
  matcher: ['/((?!_next|api|.*\\..*).*)'],
};
