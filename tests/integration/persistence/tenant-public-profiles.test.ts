// Integration tests for tenant_public_profiles persistence.
// Real Postgres; verifies upsert, slug uniqueness, publish toggle,
// + the privileged-pool getPublishedProfileBySlug filter.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  SlugTakenError,
  getProfileByTenant,
  getPublishedProfileBySlug,
  setProfilePublished,
  upsertProfile,
} from '../../../src/persistence/tenant-public-profiles.js';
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

describe('upsertProfile', () => {
  it('creates a profile with default unpublished state', async () => {
    const tenant = await createTestTenant();
    const profile = await upsertProfile(tenant.id, {
      slug: 'happy-path-slug',
      tagline: 'A tagline',
      description: 'About us.',
      hoursText: 'Mon-Fri',
      services: [{ name: 'Drain', description: 'Same-day' }],
      faqs: [{ question: 'Q', answer: 'A' }],
      contactEmail: 'contact@example.com',
      contactPhone: '+1-555-555-1212',
    });
    expect(profile.slug).toBe('happy-path-slug');
    expect(profile.isPublished).toBe(false);
    expect(profile.services).toEqual([{ name: 'Drain', description: 'Same-day' }]);
    expect(profile.faqs).toEqual([{ question: 'Q', answer: 'A' }]);
    expect(profile.contactEmail).toBe('contact@example.com');
  });

  it('updates the existing profile in place (one row per tenant)', async () => {
    const tenant = await createTestTenant();
    await upsertProfile(tenant.id, { slug: 'one-row-v1' });
    const updated = await upsertProfile(tenant.id, {
      slug: 'one-row-v2',
      tagline: 'Renamed.',
    });
    expect(updated.slug).toBe('one-row-v2');
    expect(updated.tagline).toBe('Renamed.');
    const reread = await getProfileByTenant(tenant.id);
    expect(reread?.slug).toBe('one-row-v2');
  });

  it('refuses a slug already used by another tenant', async () => {
    const tenantA = await createTestTenant('slug-a');
    const tenantB = await createTestTenant('slug-b');
    await upsertProfile(tenantA.id, { slug: 'duplicate-slug' });
    await expect(
      upsertProfile(tenantB.id, { slug: 'duplicate-slug' }),
    ).rejects.toBeInstanceOf(SlugTakenError);
  });
});

describe('publish + unpublish + getPublishedProfileBySlug', () => {
  it('returns the profile only when published', async () => {
    const tenant = await createTestTenant();
    await upsertProfile(tenant.id, {
      slug: 'pub-cycle-slug',
      tagline: 'Live.',
    });
    // Draft state: public path returns null.
    expect(await getPublishedProfileBySlug('pub-cycle-slug')).toBeNull();
    // Publish: now it surfaces.
    await setProfilePublished(tenant.id, true);
    const found = await getPublishedProfileBySlug('pub-cycle-slug');
    expect(found?.profile.slug).toBe('pub-cycle-slug');
    expect(found?.tenantName).toBe(tenant.name);
    // Unpublish: 404 again.
    await setProfilePublished(tenant.id, false);
    expect(await getPublishedProfileBySlug('pub-cycle-slug')).toBeNull();
  });

  it('public lookup is null for an unknown slug', async () => {
    expect(await getPublishedProfileBySlug('does-not-exist')).toBeNull();
  });
});

describe('getProfileByTenant', () => {
  it('returns null when no profile row exists yet', async () => {
    const tenant = await createTestTenant();
    expect(await getProfileByTenant(tenant.id)).toBeNull();
  });

  it('returns the profile under the tenant context', async () => {
    const tenant = await createTestTenant();
    await upsertProfile(tenant.id, { slug: 'fetch-by-tenant' });
    const profile = await getProfileByTenant(tenant.id);
    expect(profile?.slug).toBe('fetch-by-tenant');
  });
});
