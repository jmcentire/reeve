// Provision a Telnyx phone number for a tenant.
//
// Usage:
//   tsx ops/scripts/provision-tenant.ts <tenant-id> [--area-code 415]
//   tsx ops/scripts/provision-tenant.ts <tenant-id> --confirm-prod   # required when env LOOKS production-shaped
//
// Reads from env:
//   TELNYX_API_KEY        — platform Telnyx key (account-level)
//   REEVE_BASE_URL        — public base URL of the reeve app
//   NODE_ENV              — guard: production-mode requires --confirm-prod
//   SIGNET_STUB_*         — env-derived encryption key (dev path)
//
// Idempotent. Safe to re-run; will exit early with the existing number
// if the tenant is already provisioned in the signet vault.
//
// Prod guard: ordering a real Telnyx number costs money and wires
// webhooks at REEVE_BASE_URL. Running with a real production-style
// API key against a dev REEVE_BASE_URL would order a number nobody
// can reach. The script blocks unless either:
//   - NODE_ENV !== 'production' AND REEVE_BASE_URL doesn't look prod, OR
//   - the operator passes --confirm-prod explicitly.

import { loadEnv } from '../../src/config/env.js';
import { tenantId as toTenantId } from '../../src/domain/types.js';
import {
  RestTelnyxProvisioningClient,
  provisionTenantNumber,
} from '../../src/jobs/provision-tenant.js';
import { logger } from '../../src/observability/logger.js';
import { getSignet } from '../../src/signet/stub.js';

interface CliArgs {
  readonly tenantId: string;
  readonly areaCode: string | null;
  readonly confirmProd: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args = argv.slice(2);
  const tenantId = args[0];
  if (!tenantId || tenantId.startsWith('-')) {
    throw new Error('usage: provision-tenant.ts <tenant-id> [--area-code 415] [--confirm-prod]');
  }
  let areaCode: string | null = null;
  let confirmProd = false;
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--area-code') {
      areaCode = args[i + 1] ?? null;
      i += 1;
    } else if (args[i] === '--confirm-prod') {
      confirmProd = true;
    }
  }
  return { tenantId, areaCode, confirmProd };
}

// "Looks production-shaped" is a heuristic. We don't have a reliable
// signal for "this Telnyx key is real money," so we check the easier
// proxy: the destination URL the webhooks will be wired to. If it
// isn't localhost / *.example.* / *.ngrok-free.app / *.staging., we
// treat it as production and demand confirmation.
function looksProdBaseUrl(baseUrl: string): boolean {
  const u = new URL(baseUrl);
  const host = u.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return false;
  if (host.endsWith('.example.com') || host.endsWith('.example.invalid')) return false;
  if (host.includes('ngrok')) return false;
  if (host.includes('staging') || host.includes('dev.')) return false;
  return true;
}

async function main(): Promise<void> {
  const env = loadEnv();
  if (!env.TELNYX_REEVE_API_KEY) {
    throw new Error('TELNYX_REEVE_API_KEY is not set');
  }
  const { tenantId, areaCode, confirmProd } = parseArgs(process.argv);

  const isProd = env.NODE_ENV === 'production' || looksProdBaseUrl(env.REEVE_BASE_URL);
  if (isProd && !confirmProd) {
    throw new Error(
      `Refusing to provision against a production-shaped environment without --confirm-prod. NODE_ENV=${env.NODE_ENV}, REEVE_BASE_URL=${env.REEVE_BASE_URL}. Re-run with --confirm-prod if this is intentional.`,
    );
  }

  const client = new RestTelnyxProvisioningClient({ apiKey: env.TELNYX_REEVE_API_KEY });
  const result = await provisionTenantNumber({
    tenantId: toTenantId(tenantId),
    baseUrl: env.REEVE_BASE_URL,
    ...(areaCode ? { areaCode } : {}),
    client,
    signet: getSignet(),
  });

  if (result.alreadyProvisioned) {
    logger.info(
      { tenantId, phoneNumber: result.phoneNumber },
      'tenant already has a number; nothing to do',
    );
    process.stdout.write(`already provisioned: ${result.phoneNumber}\n`);
    return;
  }

  process.stdout.write(
    [
      `provisioned: ${result.phoneNumber}`,
      `  messaging_profile_id   = ${result.messagingProfileId}`,
      `  call_control_app_id    = ${result.callControlAppId}`,
      `  phone_number_id        = ${result.phoneNumberId}`,
      `  signet vault key       = (tenant=${tenantId}, vendor=telnyx, key=sender_number)`,
      '',
    ].join('\n'),
  );
}

main().catch((err) => {
  logger.error({ err: err instanceof Error ? err.message : err }, 'provision-tenant: failed');
  process.exit(1);
});
