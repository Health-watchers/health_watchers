import { NextRequest, NextResponse } from 'next/server';

// NOTE: Content Security Policy (including the per-request nonce) is handled
// exclusively by the root middleware (apps/web/middleware.ts). This secondary
// middleware only performs auth/role routing and intentionally does NOT set
// CSP headers, to avoid emitting conflicting policies. Keep CSP logic in the
// root middleware so the nonce stays consistent across all rendered pages.

const STAFF_LOGIN = '/login';
const PORTAL_LOGIN = '/portal/login';
const ONBOARDING_PATH = '/onboarding';

const STAFF_PUBLIC = ['/login', '/forgot-password', '/reset-password', '/mfa'];
const PORTAL_PUBLIC = ['/portal/login'];
/** Reachable whether or not the visitor is signed in (e.g. "This wasn't me" alert links). */
const ALWAYS_PUBLIC = ['/not-me'];

const ADMIN_PATHS = ['/settings', '/reports', '/users', '/billing'];
const ADMIN_ROLES = ['CLINIC_ADMIN', 'SUPER_ADMIN'];
/** Admin paths that answer non-admins with a 403 page instead of redirecting home. */
const FORBIDDEN_ON_DENY = ['/settings/staff'];

/**
 * Marker query param set on every redirect issued by this middleware. If a
 * request already carries it we know we have been redirected at least once and
 * must not redirect again (prevents redirect loops when the root middleware and
 * this middleware disagree about auth state).
 */
const REDIRECT_MARKER = '_mw_redirect';

function isStaffPublic(pathname: string): boolean {
  return STAFF_PUBLIC.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function isAdminPath(pathname: string): boolean {
  return ADMIN_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

/** Decode JWT payload without verification (verification happens on the API). */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const base64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(base64));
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

/** Build a redirect response tagged with the loop-guard marker. */
function redirectOnce(url: URL): NextResponse {
  url.searchParams.set(REDIRECT_MARKER, '1');
  return NextResponse.redirect(url);
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const alreadyRedirected = request.nextUrl.searchParams.has(REDIRECT_MARKER);

  if (ALWAYS_PUBLIC.some((path) => pathname === path || pathname.startsWith(`${path}/`))) {
    return NextResponse.next();
  }

  // ── Portal routes (/portal/*) ─────────────────────────────────────────────
  if (pathname.startsWith('/portal')) {
    const isPortalPublic = PORTAL_PUBLIC.some(
      (s) => pathname === s || pathname.startsWith(`${s}/`)
    );
    const portalToken = request.cookies.get('portalAccessToken')?.value;
    const hasValidPortalToken = isUsableToken(portalToken);

    if (!hasValidPortalToken && !isPortalPublic) {
      if (alreadyRedirected) return NextResponse.next();
      const loginUrl = new URL(PORTAL_LOGIN, request.url);
      // Store the intended URL so login can redirect back after auth
      loginUrl.searchParams.set('returnTo', pathname);
      return redirectOnce(loginUrl);
    }
    if (hasValidPortalToken && isPortalPublic) {
      if (alreadyRedirected) return NextResponse.next();
      // If a returnTo was stored (e.g. deep link), honour it after login
      const returnTo = request.nextUrl.searchParams.get('returnTo');
      const safeReturnTo = returnTo && returnTo.startsWith('/portal/') ? returnTo : '/portal/dashboard';
      return redirectOnce(new URL(safeReturnTo, request.url));
    }
    return NextResponse.next();
  }

  // ── Portal deep links must not expose admin routes ────────────────────────
  // If someone tries to deep-link to an admin path via /portal/, block it
  if (pathname.startsWith('/portal/')) {
    const adminPatterns = ['/portal/patients', '/portal/encounters/new', '/portal/settings/staff', '/portal/users', '/portal/billing', '/portal/reports', '/portal/audit-log'];
    if (adminPatterns.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
      if (alreadyRedirected) return NextResponse.next();
      return redirectOnce(new URL('/portal/dashboard', request.url));
    }
  }

  // ── Staff routes ──────────────────────────────────────────────────────────
  const accessToken = request.cookies.get('accessToken')?.value;
  const hasValidAccessToken = isUsableToken(accessToken);
  const isPublic = isStaffPublic(pathname);

  if (!hasValidAccessToken && !isPublic) {
    if (alreadyRedirected) return NextResponse.next();
    const loginUrl = new URL(STAFF_LOGIN, request.url);
    loginUrl.searchParams.set('returnTo', pathname);
    return redirectOnce(loginUrl);
  }
  if (hasValidAccessToken && isPublic) {
    if (alreadyRedirected) return NextResponse.next();
    return redirectOnce(new URL('/', request.url));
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
        if (alreadyRedirected) return NextResponse.next();
        return redirectOnce(new URL(ONBOARDING_PATH, request.url));
      }
    }

    // ── Admin path guard ────────────────────────────────────────────────────
    if (isAdminPath(pathname)) {
      const role = payload?.role as string | undefined;
      if (!role || !ADMIN_ROLES.includes(role)) {
        if (FORBIDDEN_ON_DENY.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
          return NextResponse.rewrite(new URL('/forbidden', request.url), { status: 403 });
        }
        if (alreadyRedirected) return NextResponse.next();
        return redirectOnce(new URL('/', request.url));
      }
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next|api|.*\\..*).*)'],
};
