// Privileged auth-flow connection pool. Used for operations that need to
// bypass row-level security:
//   - looking up operators by email (pre-tenant, no context yet)
//   - reading/writing magic_links (no tenant column)
//   - inserting auth_events (no RLS)
//   - inserting operator_sessions (during creation, before tenant context exists)
//
// Production: a dedicated `reeve_auth` role with BYPASSRLS attribute and
// narrowly-scoped GRANTs (SELECT on operators, full DML on the auth tables,
// nothing else).
//
// Local dev: defaults to the Mac superuser (the OS user) which has
// BYPASSRLS implicitly. Production/staging MUST set AUTH_DATABASE_URL
// explicitly — we throw rather than fall back to a $USER@host string
// that, on Fly's container, would resolve to `root@host` and silently
// fail every health check.

import pg from 'pg';
import { logger } from '../observability/logger.js';

let authPool: pg.Pool | undefined;

function defaultAuthConnectionString(): string {
  if (process.env.AUTH_DATABASE_URL) return process.env.AUTH_DATABASE_URL;
  const nodeEnv = process.env.NODE_ENV;
  if (nodeEnv && nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new Error(
      `AUTH_DATABASE_URL is required when NODE_ENV=${nodeEnv}. The Mac-superuser fallback is dev-only.`,
    );
  }
  // Dev/test only: derive a superuser connection from DATABASE_URL by
  // replacing the user and removing the password. On macOS the local
  // superuser is typically the OS user.
  const dbUrl = process.env.DATABASE_URL ?? '';
  const url = new URL(dbUrl);
  const user = process.env.USER ?? 'postgres';
  return `postgres://${user}@${url.host}${url.pathname}${url.search}`;
}

export function getAuthPool(): pg.Pool {
  if (authPool) return authPool;
  authPool = new pg.Pool({
    connectionString: defaultAuthConnectionString(),
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  authPool.on('error', (err) => {
    logger.error({ err }, 'auth pool error');
  });
  return authPool;
}

export async function closeAuthPool(): Promise<void> {
  if (authPool) {
    await authPool.end();
    authPool = undefined;
  }
}
