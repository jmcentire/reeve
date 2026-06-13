// One-time bootstrap: create the application + auth roles on a Neon
// database. Idempotent — re-running rotates the passwords (visible
// only via the JSON output of this script; printed once, not persisted).
//
// Why two roles:
//   reeve      — application connection. NOBYPASSRLS, so RLS policies
//                actually enforce. The runtime sets app.current_tenant_id
//                via withTenant() before every business-table query.
//   reeve_auth — auth-flow connection. BYPASSRLS, used only by
//                auth-pool.ts for cross-tenant lookups (operators by
//                email, magic_links, auth_events). The runtime never
//                lets agents touch this pool.
//
// Both roles inherit default privileges from `neondb_owner`, so any
// table neondb_owner creates afterwards (e.g. via migrations) auto-
// grants DML to both. Run this BEFORE applying migrations to a fresh
// branch.
//
// Usage:
//   tsx ops/scripts/setup-neon-roles.ts --owner-uri <neondb_owner uri>
//
// Output: JSON with the two connection URIs to deposit as Fly secrets.
//
// SECURITY: the JSON contains plaintext role passwords. Treat the
// output as a one-shot value:
//   1. `umask 077; tsx ... > /tmp/roles.$$.json` (mode 600 from the start)
//   2. Pipe directly into `fly secrets set` rather than redirect when
//      possible.
//   3. `shred -u /tmp/roles.$$.json` once Fly has accepted the secrets.
// Avoid redirecting via tee, less, or anything that touches the
// terminal scrollback / shell history.

import { randomBytes } from 'node:crypto';
import pg from 'pg';

interface CliArgs {
  readonly ownerUri: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args = argv.slice(2);
  const idx = args.indexOf('--owner-uri');
  if (idx === -1 || !args[idx + 1]) {
    throw new Error('usage: setup-neon-roles.ts --owner-uri <neondb_owner connection uri>');
  }
  const ownerUri = args[idx + 1];
  if (!ownerUri) throw new Error('owner uri must be non-empty');
  return { ownerUri };
}

function randomPassword(): string {
  return randomBytes(24).toString('hex'); // 48 hex chars
}

interface SetupResult {
  readonly reeveUri: string;
  readonly reeveAuthUri: string;
  readonly host: string;
  readonly database: string;
}

async function setupRoles(ownerUri: string): Promise<SetupResult> {
  const reevePassword = randomPassword();
  const reeveAuthPassword = randomPassword();

  const client = new pg.Client({ connectionString: ownerUri });
  await client.connect();
  try {
    // The owner runs both DDL statements; the resulting roles are
    // separate from the owner. Idempotency via DO blocks: re-running
    // alters the password and attribute set without trying to
    // re-create.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve') THEN
          EXECUTE 'CREATE ROLE reeve LOGIN PASSWORD ''${reevePassword}'' NOBYPASSRLS';
        ELSE
          EXECUTE 'ALTER ROLE reeve WITH LOGIN PASSWORD ''${reevePassword}'' NOBYPASSRLS';
        END IF;
      END$$;
    `);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve_auth') THEN
          EXECUTE 'CREATE ROLE reeve_auth LOGIN PASSWORD ''${reeveAuthPassword}'' BYPASSRLS';
        ELSE
          EXECUTE 'ALTER ROLE reeve_auth WITH LOGIN PASSWORD ''${reeveAuthPassword}'' BYPASSRLS';
        END IF;
      END$$;
    `);

    // Schema usage so the new roles can resolve table names.
    await client.query('GRANT USAGE, CREATE ON SCHEMA public TO reeve');
    await client.query('GRANT USAGE, CREATE ON SCHEMA public TO reeve_auth');

    // Default privileges: any table the owner creates from now on grants
    // DML to both roles. This is the load-bearing clause for the
    // migration flow — neondb_owner runs migrations, the new tables are
    // immediately accessible to reeve and reeve_auth.
    await client.query(`
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO reeve, reeve_auth
    `);
    await client.query(`
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        GRANT USAGE, SELECT ON SEQUENCES TO reeve, reeve_auth
    `);
    await client.query(`
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        GRANT EXECUTE ON FUNCTIONS TO reeve, reeve_auth
    `);

    // For tables already created (none on a fresh branch, but the
    // script is idempotent): grant explicitly so re-running picks up
    // anything created between role-setup and migrations.
    await client.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO reeve, reeve_auth
    `);
    await client.query(`
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO reeve, reeve_auth
    `);
    await client.query(`
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO reeve, reeve_auth
    `);

    // Append-only invariant (GAP-F-005): the application role must NOT be
    // able to UPDATE or DELETE rows on the audit/append-only tables. The
    // blanket GRANTs above (and the ALTER DEFAULT PRIVILEGES) hand reeve
    // UPDATE/DELETE on every table, so we claw it back here for the
    // append-only set. The matching forward migrations
    // (20260505020000_business_analyses, 20260613075422_events_revoke_update_delete)
    // do the same at migration time; this keeps the role bootstrap and the
    // schema in agreement and makes a re-run of this script idempotent with
    // the invariant rather than silently re-granting the privilege.
    //
    // Guarded by to_regclass so a fresh branch (tables not yet migrated)
    // does not error — the migration revokes when the table is created.
    // Only `reeve` (the NOBYPASSRLS application role) is targeted; the
    // append-only constraint is about the application connection.
    await client.query(`
      DO $$
      DECLARE
        append_only_table text;
      BEGIN
        FOREACH append_only_table IN ARRAY ARRAY['events', 'business_analyses']
        LOOP
          IF to_regclass('public.' || append_only_table) IS NOT NULL THEN
            EXECUTE format('REVOKE UPDATE, DELETE ON public.%I FROM reeve', append_only_table);
          END IF;
        END LOOP;
      END$$;
    `);
  } finally {
    await client.end();
  }

  // Reuse host/database from the owner URI; substitute user+password.
  const url = new URL(ownerUri);
  const host = url.host;
  const database = url.pathname.replace(/^\//, '');
  const params = url.search;

  const reeveUri = `postgresql://reeve:${reevePassword}@${host}${url.pathname}${params || '?sslmode=require'}`;
  const reeveAuthUri = `postgresql://reeve_auth:${reeveAuthPassword}@${host}${url.pathname}${params || '?sslmode=require'}`;

  return { reeveUri, reeveAuthUri, host, database };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  const result = await setupRoles(args.ownerUri);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

export { setupRoles };
