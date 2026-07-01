// Hono middleware that validates the session cookie and attaches the
// authenticated operator + tenant to the request context. Routes that
// require authentication call `requireAuth` which short-circuits with 401
// if the request is unauthenticated. Routes with a role gate call
// `requireRole` which short-circuits with 403 when the operator's role
// is outside the allowed set.

import type { Context, Next } from 'hono';
import type { Operator, OperatorRole, Tenant } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import { getOperatorById } from '../../persistence/operators.js';
import { type OperatorSession, validateSession } from '../../persistence/sessions.js';
import { readSessionCookie } from './cookies.js';

export interface AuthContext {
  readonly session: OperatorSession;
  readonly operator: Operator;
  readonly tenantId: Tenant['id'];
}

// Attach AuthContext to Hono's variables when present.
declare module 'hono' {
  interface ContextVariableMap {
    auth?: AuthContext;
  }
}

export async function sessionMiddleware(c: Context, next: Next): Promise<void> {
  const token = readSessionCookie(c);
  if (token) {
    const session = await validateSession(token);
    if (session) {
      // getOperatorById sets its own tenant context (withTenant). Wrapping it
      // in a second withTenant here opened a redundant outer transaction and
      // held TWO pool connections per authenticated request — a max:10-pool
      // deadlock on the hot path under concurrency (DeepSec SEQ3). Call it
      // directly; the GUC lifetime stays bound to its own transaction.
      const operator = await getOperatorById(session.tenantId, session.operatorId);
      if (operator) {
        c.set('auth', { session, operator, tenantId: session.tenantId });
      } else {
        logger.warn(
          { session_id: session.id, operator_id: session.operatorId },
          'session references missing operator',
        );
      }
    }
  }
  await next();
}

export function requireAuth(c: Context): AuthContext | Response {
  const auth = c.get('auth');
  if (!auth) {
    if (c.req.header('Accept')?.includes('application/json')) {
      return c.json({ error: 'unauthenticated' }, 401);
    }
    return c.redirect('/login');
  }
  return auth;
}

// Returns the AuthContext when the operator's role is in `allowed`,
// otherwise short-circuits with 401 (unauthenticated) or 403 (wrong role).
// JSON requests get JSON; HTML requests get a redirect to /login on 401
// and a 403 page on 403.
export function requireRole(c: Context, allowed: readonly OperatorRole[]): AuthContext | Response {
  const auth = requireAuth(c);
  if (!('operator' in auth)) return auth;
  if (!allowed.includes(auth.operator.role)) {
    if (c.req.header('Accept')?.includes('application/json')) {
      return c.json({ error: 'forbidden' }, 403);
    }
    return c.html(
      '<!doctype html><meta charset="utf-8"><title>Forbidden</title>' +
        '<p>Your role does not have access to this page.</p>',
      403,
    );
  }
  return auth;
}
