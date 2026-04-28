// Hono middleware that validates the session cookie and attaches the
// authenticated operator + tenant to the request context. Routes that
// require authentication call `requireAuth` which short-circuits with 401
// if the request is unauthenticated.

import type { Context, Next } from 'hono';
import type { Operator, Tenant } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import { getOperatorById } from '../../persistence/operators.js';
import { type OperatorSession, validateSession } from '../../persistence/sessions.js';
import { withTenant } from '../../persistence/tenant-context.js';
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
      const operator = await withTenant(session.tenantId, async (client) => {
        const result = await getOperatorById(session.tenantId, session.operatorId);
        void client;
        return result;
      });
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
