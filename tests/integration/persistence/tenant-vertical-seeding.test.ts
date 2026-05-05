// Integration tests for vertical-template persistence + seeding.
// Real Postgres; verifies setTenantVertical (with fallback),
// seedPublicProfileFromVertical (idempotency, derived defaults,
// fallback ticket), and the auto-dismiss-banner discipline.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  setTenantVertical,
  UnknownVerticalError,
  assertKnownVertical,
} from '../../../src/persistence/tenant-vertical.js';
import {
  seedPublicProfileFromVertical,
} from '../../../src/persistence/tenant-public-profile-seeder.js';
import {
  getProfileByTenant,
  upsertProfile,
} from '../../../src/persistence/tenant-public-profiles.js';
import { listTickets } from '../../../src/persistence/tickets.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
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

describe('setTenantVertical', () => {
  it('writes a known vertical id and returns it intact', async () => {
    const tenant = await createTestTenant();
    const result = await setTenantVertical(tenant.id, 'plumbing');
    expect(result.writtenId).toBe('plumbing');
    expect(result.fellBackFromUnknownId).toBeNull();
    expect(result.tenant.verticalId).toBe('plumbing');
    const reread = await getTenantById(tenant.id);
    expect(reread?.verticalId).toBe('plumbing');
  });

  it('falls back to general_services on unknown id and reports the original', async () => {
    const tenant = await createTestTenant();
    const result = await setTenantVertical(tenant.id, 'made_up_widget_business');
    expect(result.writtenId).toBe('general_services');
    expect(result.fellBackFromUnknownId).toBe('made_up_widget_business');
  });
});

describe('assertKnownVertical', () => {
  it('throws UnknownVerticalError for unknown id', () => {
    expect(() => assertKnownVertical('not_a_real_vertical')).toThrow(UnknownVerticalError);
  });

  it('does not throw for known id', () => {
    expect(() => assertKnownVertical('plumbing')).not.toThrow();
    expect(() => assertKnownVertical('general_services')).not.toThrow();
  });
});

describe('seedPublicProfileFromVertical', () => {
  it('seeds a non-empty draft profile for plumbing', async () => {
    const tenant = await createTestTenant('plumb-seed');
    const result = await seedPublicProfileFromVertical(tenant.id, 'plumbing');
    expect(result.action).toBe('seeded');
    expect(result.verticalIdUsed).toBe('plumbing');
    expect(result.profile.tagline).not.toBe('');
    expect(result.profile.description).not.toBe('');
    expect(result.profile.services.length).toBeGreaterThan(0);
    expect(result.profile.faqs.length).toBeGreaterThan(0);
    expect(result.profile.isPublished).toBe(false);
    // Banner not yet dismissed — operator hasn't engaged.
    expect(result.profile.onboardingBannerDismissed).toBe(false);
  });

  it('falls back to general_services on unknown id and files a low-priority ticket', async () => {
    const tenant = await createTestTenant('fallback-seed');
    const result = await seedPublicProfileFromVertical(
      tenant.id,
      'a_completely_made_up_vertical',
    );
    expect(result.action).toBe('fell_back_to_general');
    expect(result.verticalIdUsed).toBe('general_services');
    expect(result.profile.services).toEqual([]); // general_services has no typicalServices
    // But tagline + description + faqs all non-empty (catch-all guarantee).
    expect(result.profile.tagline).not.toBe('');
    expect(result.profile.description).not.toBe('');
    expect(result.profile.faqs.length).toBeGreaterThan(0);
    // Fallback ticket was created.
    const tickets = await listTickets(tenant.id);
    expect(tickets.some((t) => t.title.includes('generic template'))).toBe(true);
    expect(tickets.find((t) => t.title.includes('generic template'))?.priority).toBe('low');
  });

  it('does NOT create a fallback ticket for a known vertical', async () => {
    const tenant = await createTestTenant('known-no-ticket');
    await seedPublicProfileFromVertical(tenant.id, 'electrical');
    const tickets = await listTickets(tenant.id);
    expect(tickets.find((t) => t.title.includes('generic template'))).toBeUndefined();
  });

  it('is idempotent — re-seeding does NOT clobber operator edits', async () => {
    const tenant = await createTestTenant('idem-seed');
    await seedPublicProfileFromVertical(tenant.id, 'plumbing');
    // Operator edits via the same upsertProfile path the route uses.
    await upsertProfile(tenant.id, {
      slug: 'my-shop',
      tagline: 'OPERATOR EDIT',
      description: 'My custom description',
      services: [{ name: 'Custom service', description: '' }],
      faqs: [],
      dismissOnboardingBanner: true,
    });
    const operatorEdited = await getProfileByTenant(tenant.id);
    expect(operatorEdited?.tagline).toBe('OPERATOR EDIT');
    expect(operatorEdited?.onboardingBannerDismissed).toBe(true);

    // Re-seed (e.g. operator re-runs onboarding step 2). Should be no-op.
    const reseed = await seedPublicProfileFromVertical(tenant.id, 'electrical');
    expect(reseed.action).toBe('already_exists');
    const stillThere = await getProfileByTenant(tenant.id);
    expect(stillThere?.tagline).toBe('OPERATOR EDIT');
    expect(stillThere?.onboardingBannerDismissed).toBe(true);
  });

  it('seeded profile keeps banner=false even though upsert was called', async () => {
    // Defensive: confirm the seeder does NOT pass dismissOnboardingBanner.
    const tenant = await createTestTenant('banner-default-false');
    const result = await seedPublicProfileFromVertical(tenant.id, 'salon');
    expect(result.profile.onboardingBannerDismissed).toBe(false);
  });

  it('explicit operator save flips the banner dismissed flag', async () => {
    const tenant = await createTestTenant('banner-flip');
    await seedPublicProfileFromVertical(tenant.id, 'plumbing');
    const before = await getProfileByTenant(tenant.id);
    expect(before?.onboardingBannerDismissed).toBe(false);
    await upsertProfile(tenant.id, {
      slug: before?.slug ?? 'fallback',
      tagline: 'still drafting',
      dismissOnboardingBanner: true,
    });
    const after = await getProfileByTenant(tenant.id);
    expect(after?.onboardingBannerDismissed).toBe(true);
  });
});
