// Provision (or revoke) platform-admin authority for an operator.
//
// Platform-admin authority is a SERVER-PROVISIONED row in platform_admins
// (DeepSec SEQ1). It is NEVER inferred from a request or a self-asserted
// email. This script is the out-of-band provisioning path — run it with
// owner-level DB credentials. After deploying the platform_admins migration
// to a fresh environment, run this once so the founder can reach /admin
// (the table starts empty and the gate is fail-closed).
//
// Usage:
//   tsx ops/scripts/grant-platform-admin.ts --operator <operator-id>
//   tsx ops/scripts/grant-platform-admin.ts --email <email>
//   tsx ops/scripts/grant-platform-admin.ts --from-env
//       # provision every operator whose email is on REEVE_PLATFORM_ADMIN_EMAILS
//   tsx ops/scripts/grant-platform-admin.ts --revoke --operator <operator-id>
//   tsx ops/scripts/grant-platform-admin.ts --list
//
// Connection: --database-url <uri> or DATABASE_URL. Must be an
// owner/privileged role — reeve_auth has SELECT only on platform_admins.

import pg from 'pg';
import { operatorId as toOperatorId } from '../../src/domain/types.js';
import {
  grantPlatformAdmin,
  listPlatformAdmins,
  revokePlatformAdmin,
} from '../../src/persistence/platform-admins.js';

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}
function fail(line: string): never {
  process.stderr.write(`${line}\n`);
  process.exit(1);
}

interface Args {
  readonly operator?: string;
  readonly email?: string;
  readonly fromEnv: boolean;
  readonly revoke: boolean;
  readonly list: boolean;
  readonly databaseUrl?: string;
}

function parseArgs(argv: readonly string[]): Args {
  let operator: string | undefined;
  let email: string | undefined;
  let databaseUrl: string | undefined;
  let fromEnv = false;
  let revoke = false;
  let list = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--operator':
        i += 1;
        operator = argv[i];
        break;
      case '--email':
        i += 1;
        email = argv[i];
        break;
      case '--database-url':
        i += 1;
        databaseUrl = argv[i];
        break;
      case '--from-env':
        fromEnv = true;
        break;
      case '--revoke':
        revoke = true;
        break;
      case '--list':
        list = true;
        break;
      default:
        fail(`Unknown argument: ${arg ?? '<undefined>'}`);
    }
  }
  return { operator, email, fromEnv, revoke, list, databaseUrl };
}

// Resolve an operator email to its (globally-unique) operator id.
async function resolveOperatorIdByEmail(
  client: pg.PoolClient,
  email: string,
): Promise<string | null> {
  const result = await client.query<{ id: string }>('SELECT id FROM operators WHERE email = $1', [
    email,
  ]);
  return result.rows[0]?.id ?? null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const connectionString = args.databaseUrl ?? process.env.DATABASE_URL;
  if (!connectionString) {
    fail('Set --database-url or DATABASE_URL (owner-level credentials required).');
  }

  const pool = new pg.Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  try {
    if (args.list) {
      const admins = await listPlatformAdmins(client);
      if (admins.length === 0) {
        out('No platform admins provisioned (the /admin console is closed).');
      } else {
        for (const a of admins) {
          out(`${a.operatorId}\tgranted_at=${a.grantedAt.toISOString()}\tby=${a.grantedBy ?? '-'}`);
        }
      }
      return;
    }

    // Collect the operator ids to act on.
    const targets: string[] = [];
    if (args.operator) {
      targets.push(args.operator);
    }
    if (args.email) {
      const id = await resolveOperatorIdByEmail(client, args.email);
      if (!id) fail(`No operator found with email ${args.email}.`);
      targets.push(id);
    }
    if (args.fromEnv) {
      const raw = process.env.REEVE_PLATFORM_ADMIN_EMAILS ?? '';
      const emails = raw
        .split(',')
        .map((e) => e.trim())
        .filter((e) => e.length > 0);
      if (emails.length === 0) fail('REEVE_PLATFORM_ADMIN_EMAILS is empty.');
      for (const e of emails) {
        const id = await resolveOperatorIdByEmail(client, e);
        if (!id) {
          out(`! no operator yet for ${e} — skipped (have them sign up first, then re-run)`);
          continue;
        }
        targets.push(id);
      }
    }

    if (targets.length === 0) {
      fail('Nothing to do. Pass --operator <id>, --email <email>, --from-env, or --list.');
    }

    for (const id of targets) {
      const opId = toOperatorId(id);
      if (args.revoke) {
        await revokePlatformAdmin(client, opId);
        out(`revoked platform-admin: ${id}`);
      } else {
        await grantPlatformAdmin(client, opId, 'ops/grant-platform-admin', undefined);
        out(`granted platform-admin: ${id}`);
      }
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  fail(err instanceof Error ? err.message : String(err));
});
