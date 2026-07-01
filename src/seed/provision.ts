// Make a seeded tenant SEND-CAPABLE (plan 04, Phase 3).
//
// A freshly `createTenant`'d tenant is born fail-closed: security_state
// 'keys_missing' (kindex 69d1858ffdd1), so its effective_external_authority
// denies every outbound action until required send credentials are observed.
// The simulation runner solves this inline (runner.ts:91-107) by putting the
// Google + Telnyx credentials into Signet and reconciling the tenant's
// security_state. The seed harness needs the SAME wiring for every seeded
// tenant it wants to be shippable, so it is extracted here as a reusable src/
// function (the test fixtures' provisionSendCapabilities is test-only; this is
// the production-side analogue the corpus orchestrator calls).
//
// This mirrors runner.ts:91-107 exactly: the two baseline send credentials
// (google/oauth_access_token for email, telnyx/sender_number for SMS) plus a
// security-state reconcile so the coarse tenant-level gate reflects reality.

import type { TenantId } from '../domain/types.js';
import { reconcileTenantSecurityState } from '../jobs/credential-health.js';
import { logger } from '../observability/logger.js';
import { getSignet } from '../signet/stub.js';

// The stub credential VALUES here are inert placeholders — the shipper's vendor
// adapters are stubbed in the seed/test path, and the LIVE per-action F-001
// preflight only checks credential PRESENCE for these keys. A real send would
// require real tokens; the seed corpus never touches a live vendor.
const SEED_GOOGLE_OAUTH_TOKEN = 'seed-google-oauth-token';
const SEED_TELNYX_SENDER_NUMBER = '+15555550100';

// Put the baseline send credentials for a seeded tenant and reconcile its
// security_state so effective_external_authority no longer fail-closes. After
// this the tenant is send-capable exactly as the simulation runner's tenant is.
export async function provisionSeedTenant(tenantId: TenantId): Promise<void> {
  const signet = getSignet();
  await signet.put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: SEED_GOOGLE_OAUTH_TOKEN,
  });
  await signet.put({
    tenantId,
    vendor: 'telnyx',
    credentialKey: 'sender_number',
    value: SEED_TELNYX_SENDER_NUMBER,
  });
  // createTenant defaults a fresh tenant to fail-closed 'keys_missing'; the
  // creds above make it credential-healthy, so reconcile the coarse column.
  const result = await reconcileTenantSecurityState({ tenantId });
  logger.debug(
    { tenantId, securityState: result.securityState },
    'seed: provisioned send capabilities for tenant',
  );
}
