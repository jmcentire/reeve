// Per-tenant receptionist voice profile (settings, not onboarding).
// Covers the migration default + the setter, since these are the
// pieces the UI sits on top of.

import { afterAll, describe, expect, it } from 'vitest';
import { closePool } from '../../../src/persistence/pool.js';
import {
  getTenantById,
  setTenantReceptionistVoiceProfile,
} from '../../../src/persistence/tenants.js';
import {
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

describe('tenants.receptionist_voice_profile', () => {
  it('defaults to warm_professional on tenant creation', async () => {
    const tenant = await createTestTenant();
    expect(tenant.receptionistVoiceProfile).toBe('warm_professional');
  });

  it('round-trips a valid profile id through the setter', async () => {
    const tenant = await createTestTenant();
    const updated = await setTenantReceptionistVoiceProfile(tenant.id, 'boutique_personal');
    expect(updated.receptionistVoiceProfile).toBe('boutique_personal');

    const reread = await getTenantById(tenant.id);
    expect(reread?.receptionistVoiceProfile).toBe('boutique_personal');
  });

  it('rejects invalid profile ids at the database CHECK constraint', async () => {
    const tenant = await createTestTenant();
    await expect(
      // Cast to bypass the TS enum guard — the test is asserting the
      // database CHECK constraint catches a runtime-invalid value.
      setTenantReceptionistVoiceProfile(
        tenant.id,
        // biome-ignore lint/suspicious/noExplicitAny: intentional cast for runtime-only test
        'not_a_real_profile' as any,
      ),
    ).rejects.toThrow();
  });

  it('keeps profiles independent across tenants', async () => {
    const a = await createTestTenant();
    const b = await createTestTenant();
    await setTenantReceptionistVoiceProfile(a.id, 'direct_transactional');
    await setTenantReceptionistVoiceProfile(b.id, 'formal_dispatch');

    const reA = await getTenantById(a.id);
    const reB = await getTenantById(b.id);
    expect(reA?.receptionistVoiceProfile).toBe('direct_transactional');
    expect(reB?.receptionistVoiceProfile).toBe('formal_dispatch');
  });
});
