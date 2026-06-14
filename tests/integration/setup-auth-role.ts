// Integration/e2e harness: run privileged auth-pool paths as the real
// reeve_auth role instead of the Mac superuser fallback. This makes the
// least-privilege grant catalog executable in local/CI tests.

import pg from 'pg';
import { applyReeveAuthGrants } from '../../ops/scripts/setup-neon-roles.js';

const TEST_AUTH_PASSWORD = 'reeve_auth_test_password';

type GlobalWithAuthRoleSetup = typeof globalThis & {
  __reeveAuthRoleSetup?: Promise<void>;
};

function defaultAuthUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.username = 'reeve_auth';
  url.password = TEST_AUTH_PASSWORD;
  return url.toString();
}

async function ensureTestAuthRole(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required for auth-role test setup');

  if (!process.env.AUTH_DATABASE_URL) {
    process.env.AUTH_DATABASE_URL = defaultAuthUrl(databaseUrl);
  }

  // When a caller explicitly provides AUTH_DATABASE_URL, respect it. The
  // preflight test will verify that connection; this harness only provisions
  // the local default role used by the repo's Makefile targets.
  if (process.env.AUTH_DATABASE_URL !== defaultAuthUrl(databaseUrl)) return;

  const cleanupUrl =
    process.env.TEST_CLEANUP_DATABASE_URL ??
    'postgres://jmcentire@localhost:5432/reeve_test?sslmode=disable';
  const client = new pg.Client({ connectionString: cleanupUrl });
  await client.connect();
  try {
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve_auth') THEN
          CREATE ROLE reeve_auth LOGIN PASSWORD '${TEST_AUTH_PASSWORD}' BYPASSRLS NOSUPERUSER;
        ELSE
          ALTER ROLE reeve_auth WITH LOGIN PASSWORD '${TEST_AUTH_PASSWORD}' BYPASSRLS NOSUPERUSER;
        END IF;
      END$$;
    `);
    await applyReeveAuthGrants(client);
  } finally {
    await client.end();
  }
}

const globalState = globalThis as GlobalWithAuthRoleSetup;
globalState.__reeveAuthRoleSetup ??= ensureTestAuthRole();
await globalState.__reeveAuthRoleSetup;
