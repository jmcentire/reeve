// Derive R2 S3-compatible credentials (access_key_id, secret_access_key)
// from an existing Cloudflare API token. Useful when the dashboard's
// one-shot display of those values was missed.
//
// The relationships (verified empirically against R2 on 2026-04-29):
//   - Access Key ID = the token's `id` field returned by
//     GET /accounts/{account_id}/tokens (32 hex chars)
//   - Secret Access Key = sha256(<token value>) hex (64 hex chars)
//   - Endpoint = https://<account_id>.r2.cloudflarestorage.com
//
// CF docs hint at this in the temp-credentials section but don't spell
// it out. The R2 Account-API-Token model reuses Cloudflare's account
// API token machinery; the token's id IS the access key id.
//
// Usage:
//   tsx ops/scripts/r2-keys-from-token.ts
//
// Reads from env (~/.profile):
//   CF_REEVE_API_TOKEN  — the token value (cfat_...)
//   CF_REEVE_ACCOUNT_ID — Cloudflare account id
//   CF_R2_AWS_S3_API    — R2 endpoint URL
//
// Prints JSON to stdout with the derived credentials.
//
// SECURITY: the JSON contains the S3 secret access key in plaintext.
// Same handling discipline as setup-neon-roles.ts:
//   1. `umask 077; tsx ... > /tmp/r2-keys.$$.json` (mode 600 from start)
//   2. Pipe to `fly secrets set` directly when possible.
//   3. `shred -u /tmp/r2-keys.$$.json` after Fly accepts the secrets.

import { createHash } from 'node:crypto';

interface DerivedKeys {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly endpoint: string;
  readonly tokenName: string;
}

interface TokenListResponse {
  readonly success: boolean;
  readonly result: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly status: string;
  }>;
}

async function deriveR2Keys(opts: {
  apiToken: string;
  accountId: string;
  endpoint: string;
  tokenName?: string;
}): Promise<DerivedKeys> {
  // Pull the token's id from the account's token list. Default: the
  // first active token. If multiple tokens exist, pass tokenName to
  // pick a specific one.
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/tokens`,
    {
      headers: { Authorization: `Bearer ${opts.apiToken}` },
    },
  );
  if (!res.ok) {
    throw new Error(`failed to list tokens: HTTP ${res.status}`);
  }
  const body = (await res.json()) as TokenListResponse;
  if (!body.success || !body.result?.length) {
    throw new Error('no tokens found on this account');
  }
  const target = opts.tokenName
    ? body.result.find((t) => t.name === opts.tokenName)
    : body.result.find((t) => t.status === 'active');
  if (!target) {
    throw new Error(`token ${opts.tokenName ? `'${opts.tokenName}'` : '<active>'} not found`);
  }

  const secretAccessKey = createHash('sha256').update(opts.apiToken).digest('hex');
  return {
    accessKeyId: target.id,
    secretAccessKey,
    endpoint: opts.endpoint,
    tokenName: target.name,
  };
}

async function main(): Promise<void> {
  const apiToken = process.env.CF_REEVE_API_TOKEN;
  const accountId = process.env.CF_REEVE_ACCOUNT_ID;
  const endpoint = process.env.CF_R2_AWS_S3_API;
  if (!apiToken || !accountId || !endpoint) {
    throw new Error(
      'missing one of CF_REEVE_API_TOKEN, CF_REEVE_ACCOUNT_ID, CF_R2_AWS_S3_API in env',
    );
  }
  const tokenName = process.argv[2]; // optional positional arg
  const keys = await deriveR2Keys({
    apiToken,
    accountId,
    endpoint,
    ...(tokenName ? { tokenName } : {}),
  });
  process.stdout.write(`${JSON.stringify(keys, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

export { deriveR2Keys };
