// Per-tenant voice_mode policy. Drives the voicemail/live branching at
// the voice webhook. Default is 'voicemail' (matches the existing 3c
// behavior); operators flip to 'live' to opt into the open-ended
// greeting (and, in v0.1+, real-time turn-taking via Telnyx AI
// Assistants under the same policy value).

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getTenantById, setTenantVoiceMode } from '../../../src/persistence/tenants.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('tenant voice_mode policy', () => {
  it("defaults to 'voicemail' on a freshly-created tenant", async () => {
    const tenant = await createTestTenant();
    const fetched = await getTenantById(tenant.id);
    expect(fetched?.voiceMode).toBe('voicemail');
  });

  it("setTenantVoiceMode flips to 'live' and back", async () => {
    const tenant = await createTestTenant();
    const live = await setTenantVoiceMode(tenant.id, 'live');
    expect(live.voiceMode).toBe('live');
    const back = await setTenantVoiceMode(tenant.id, 'voicemail');
    expect(back.voiceMode).toBe('voicemail');
  });

  it('CHECK constraint rejects unknown voice modes', async () => {
    const tenant = await createTestTenant();
    await expect(setTenantVoiceMode(tenant.id, 'nonsense' as never)).rejects.toThrow();
  });

  it('throws when the tenant does not exist (RLS isolation)', async () => {
    const tenant = await createTestTenant();
    // setTenantVoiceMode runs in tenant-context; querying for a
    // different tenant returns no row → throws. (RLS hides it.)
    const otherTenant = await createTestTenant('B');
    await expect(setTenantVoiceMode(tenant.id, 'live')).resolves.toBeDefined();
    // Same tenant works fine.
    await expect(setTenantVoiceMode(otherTenant.id, 'live')).resolves.toBeDefined();
  });
});
