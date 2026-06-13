// Platform-admin (super-admin) gate. SECURITY-CRITICAL, FAIL-CLOSED.
//
// The super-admin console is the SaaS platform surface the founder uses
// to provision / suspend / resume / archive ANY tenant. It is a strictly
// stronger authority than the per-tenant operator session: an ordinary
// operator authenticated against their own tenant must NOT reach /admin.
//
// Design (layered on the EXISTING operator session — no second auth
// system):
//   1. requireAuth(c) — the request must carry a valid operator session
//      (sessionMiddleware already attached `auth`). No session →
//      redirect to /login (HTML) or 401 (JSON), exactly like every other
//      operator route.
//   2. The authenticated operator's EMAIL must be on the platform-admin
//      allowlist (REEVE_PLATFORM_ADMIN_EMAILS, comma-separated,
//      case-insensitive). Not on the list → 404. We return 404 rather
//      than 403 so the console's existence is not disclosed to a
//      logged-in non-admin operator (no "you are forbidden from /admin"
//      breadcrumb).
//   3. FAIL-CLOSED: an unset or empty allowlist denies ALL /admin access.
//      The default state is "no platform admins", i.e. the console is
//      closed until the founder explicitly configures their email.
//
// The platform_admin LifecycleActor handed to the provisioning service is
// DERIVED from the authenticated session (operator id), NEVER from a
// client-supplied field. A client cannot assert "I am platform admin" —
// the gate proves it from the session + server-side allowlist, and the
// actor id is the server-known operator id.

import type { Context } from 'hono';
import { loadEnv } from '../../config/env.js';
import type { LifecycleActor } from '../../domain/tenant-lifecycle.js';
import { type AuthContext, requireAuth } from '../auth/middleware.js';

// Parse the allowlist once per call from env (loadEnv caches the parse).
// Empty / unset → empty set → fail-closed (nobody is an admin).
function platformAdminEmails(): ReadonlySet<string> {
  const raw = loadEnv().REEVE_PLATFORM_ADMIN_EMAILS;
  if (!raw) return new Set();
  const emails = raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);
  return new Set(emails);
}

// Pure predicate: is this email a configured platform admin? Exported for
// unit testing the allowlist semantics without an HTTP context.
export function isPlatformAdminEmail(
  email: string,
  allowlist: ReadonlySet<string> = platformAdminEmails(),
): boolean {
  return allowlist.has(email.trim().toLowerCase());
}

// Gate every /admin console route. Returns the AuthContext when the
// caller is an authenticated platform admin; otherwise returns a Response
// the handler must short-circuit on (redirect/401 when unauthenticated,
// 404 when authenticated-but-not-admin).
//
// Usage mirrors requireAuth/requireRole:
//   const admin = requirePlatformAdmin(c);
//   if (admin instanceof Response) return admin;
export function requirePlatformAdmin(c: Context): AuthContext | Response {
  const auth = requireAuth(c);
  if (auth instanceof Response) return auth; // unauthenticated → redirect/401
  if (!isPlatformAdminEmail(auth.operator.email)) {
    // 404, not 403: do not reveal /admin exists to a non-admin operator.
    // HTML callers get a generic not-found page; JSON callers get JSON.
    if (c.req.header('Accept')?.includes('application/json')) {
      return c.json({ error: 'not_found' }, 404);
    }
    return c.html(
      '<!doctype html><meta charset="utf-8"><title>Not found</title><p>Not found.</p>',
      404,
    );
  }
  return auth;
}

// Derive the platform_admin LifecycleActor from the AUTHENTICATED session.
// The actor id is the server-known operator id — never a client field.
// This is what every mutation passes to the provisioning service, which
// authorizes + audits against it.
export function platformAdminActor(auth: AuthContext): LifecycleActor {
  return { kind: 'platform_admin', id: `operator:${auth.operator.id}` };
}
