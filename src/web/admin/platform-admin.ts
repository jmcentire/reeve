// Platform-admin (super-admin) gate. SECURITY-CRITICAL, FAIL-CLOSED.
//
// The super-admin console is the SaaS platform surface the founder uses to
// provision / suspend / resume / archive ANY tenant. It is a strictly
// stronger authority than the per-tenant operator session: an ordinary
// operator authenticated against their own tenant must NOT reach /admin.
//
// Authority model (DeepSec SEQ1, CRITICAL fix):
//   1. requireAuth(c) — the request must carry a valid operator session
//      (sessionMiddleware already attached `auth`). No session → redirect to
//      /login (HTML) or 401 (JSON), exactly like every operator route.
//   2. The authenticated operator must have a SERVER-PROVISIONED row in
//      platform_admins, keyed to the operator id. Membership is granted
//      out-of-band (ops/scripts/grant-platform-admin.ts), NEVER inferred
//      from a request or a self-asserted email. Not a member → 404 (not 403,
//      so the console's existence is not disclosed to a logged-in non-admin).
//   3. FAIL-CLOSED: an empty platform_admins table denies ALL /admin access.
//      The default state is "no platform admins" — the console is closed
//      until the founder explicitly provisions an admin.
//
// Why not an email allowlist (the prior design): the gate used to admit any
// operator whose stored email string-matched REEVE_PLATFORM_ADMIN_EMAILS.
// Combined with self-serve POST /saas/signup minting an owner session for an
// attacker-asserted email, that allowed escalation to super-admin over ALL
// tenants. Authority is now a provisioned fact, not a claim.
//
// The platform_admin LifecycleActor handed to the provisioning service is
// DERIVED from the authenticated session (operator id), NEVER a client field.

import type { Context } from 'hono';
import { loadEnv } from '../../config/env.js';
import type { LifecycleActor } from '../../domain/tenant-lifecycle.js';
import { isPlatformAdmin } from '../../persistence/platform-admins.js';
import { type AuthContext, requireAuth } from '../auth/middleware.js';

// REEVE_PLATFORM_ADMIN_EMAILS is RETAINED only as a bootstrap convenience for
// ops/scripts/grant-platform-admin.ts (which resolves these emails to
// existing operators and provisions platform_admins rows). It is NO LONGER
// consulted by the request-time gate. Empty / unset → empty set.
function platformAdminEmails(): ReadonlySet<string> {
  const raw = loadEnv().REEVE_PLATFORM_ADMIN_EMAILS;
  if (!raw) return new Set();
  const emails = raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);
  return new Set(emails);
}

// Pure predicate over a bootstrap allowlist. Exported for the grant script
// and unit tests. NOT the authority for the /admin gate — see the module
// header; provisioning into platform_admins is.
export function isPlatformAdminEmail(
  email: string,
  allowlist: ReadonlySet<string> = platformAdminEmails(),
): boolean {
  return allowlist.has(email.trim().toLowerCase());
}

// Gate every /admin console route. Returns the AuthContext when the caller is
// an authenticated, provisioned platform admin; otherwise returns a Response
// the handler must short-circuit on (redirect/401 when unauthenticated, 404
// when authenticated-but-not-admin).
//
// Async because membership is a database fact (platform_admins). Usage mirrors
// requireAuth/requireRole, with an await:
//   const admin = await requirePlatformAdmin(c);
//   if (admin instanceof Response) return admin;
export async function requirePlatformAdmin(c: Context): Promise<AuthContext | Response> {
  const auth = requireAuth(c);
  if (auth instanceof Response) return auth; // unauthenticated → redirect/401
  if (!(await isPlatformAdmin(auth.operator.id))) {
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
// The actor id is the server-known operator id — never a client field. This
// is what every mutation passes to the provisioning service, which authorizes
// + audits against it.
export function platformAdminActor(auth: AuthContext): LifecycleActor {
  return { kind: 'platform_admin', id: `operator:${auth.operator.id}` };
}
