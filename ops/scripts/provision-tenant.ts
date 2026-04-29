// Provision a Telnyx phone number for a tenant.
//
// Usage (dev):
//   tsx ops/scripts/provision-tenant.ts <tenant-id> [--area-code 415]
//
// Reads from env:
//   TELNYX_API_KEY        — platform Telnyx key (account-level)
//   REEVE_BASE_URL        — public base URL of the reeve app
//   SIGNET_STUB_*         — env-derived encryption key (dev path)
//
// Idempotent. Safe to re-run; will exit early with the existing number
// if the tenant is already provisioned in the signet vault.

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
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args = argv.slice(2);
  const tenantId = args[0];
  if (!tenantId || tenantId.startsWith('-')) {
    throw new Error('usage: provision-tenant.ts <tenant-id> [--area-code 415]');
  }
  let areaCode: string | null = null;
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--area-code') {
      areaCode = args[i + 1] ?? null;
      i += 1;
    }
  }
  return { tenantId, areaCode };
}

async function main(): Promise<void> {
  const env = loadEnv();
  if (!env.TELNYX_API_KEY) {
    throw new Error('TELNYX_API_KEY is not set');
  }
  const { tenantId, areaCode } = parseArgs(process.argv);

  const client = new RestTelnyxProvisioningClient({ apiKey: env.TELNYX_API_KEY });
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
