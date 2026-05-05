// Persistence for tenant_public_profiles. The slug is the primary
// public identifier — it leaves reeve.tools in URLs and gets
// indexed by search engines + LLMs, so we treat it as immutable
// once published (the app layer enforces this; the schema allows
// edits to support pre-publish iteration).
//
// Public reads (the /p/:slug visitor path) use the privileged
// auth pool: the visitor has no tenant context, and the slug is
// the tenant identifier we look up by. We filter is_published=true
// in the SQL so an unpublished slug 404s — it never returns the
// row. Owner reads + writes use withTenant.
//
// Slug normalization: lowercased, kebab-case, [a-z0-9-]+. Reserved
// words (admin, api, signup, etc.) rejected at the validate step
// so a tenant cannot inadvertently shadow a reeve route.

import type { TenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';
import { withTenant } from './tenant-context.js';

export interface PublicService {
  readonly name: string;
  readonly description: string;
}

export interface PublicFaq {
  readonly question: string;
  readonly answer: string;
}

// Hours + contact are NOT on this row anymore — they live on the
// tenants table as canonical state, so a hours change anywhere in
// reeve is reflected on /p/:slug on the next render. The render
// helpers receive the canonical values via the joined Tenant
// object (see PublicProfileWithTenant below).
export interface TenantPublicProfile {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly slug: string;
  readonly tagline: string;
  readonly description: string;
  readonly services: readonly PublicService[];
  readonly faqs: readonly PublicFaq[];
  readonly isPublished: boolean;
  // TRUE once the operator has dismissed (or implicitly resolved
  // by saving) the "drafted from your vertical" onboarding banner.
  // Replaces the original byte-equality logic for "is this still
  // the seeded default?" — the simulacrum flagged that as fragile.
  readonly onboardingBannerDismissed: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly slug: string;
  readonly tagline: string;
  readonly description: string;
  readonly services: unknown;
  readonly faqs: unknown;
  readonly is_published: boolean;
  readonly onboarding_banner_dismissed: boolean;
  readonly created_at: Date;
  readonly updated_at: Date;
}

function rowTo(row: Row): TenantPublicProfile {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    slug: row.slug,
    tagline: row.tagline,
    description: row.description,
    services: parseServices(row.services),
    faqs: parseFaqs(row.faqs),
    isPublished: row.is_published,
    onboardingBannerDismissed: row.onboarding_banner_dismissed,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseServices(v: unknown): readonly PublicService[] {
  if (!Array.isArray(v)) return [];
  const out: PublicService[] = [];
  for (const x of v) {
    if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      const name = typeof o.name === 'string' ? o.name : null;
      const description = typeof o.description === 'string' ? o.description : '';
      if (name && name.trim().length > 0) out.push({ name, description });
    }
  }
  return out;
}

function parseFaqs(v: unknown): readonly PublicFaq[] {
  if (!Array.isArray(v)) return [];
  const out: PublicFaq[] = [];
  for (const x of v) {
    if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      const question = typeof o.question === 'string' ? o.question : null;
      const answer = typeof o.answer === 'string' ? o.answer : '';
      if (question && question.trim().length > 0) out.push({ question, answer });
    }
  }
  return out;
}

// =====================================================================
// Slug validation + normalization
// =====================================================================

// Reserved words: any path segment reeve already uses, plus
// generic admin-y terms that an attacker / accidental
// edge-case shouldn't be able to claim. The tenant's public
// page lives at /p/:slug — the slug never collides with a
// top-level route directly, but a future change could move
// the public surface to {slug}.reeve.tools, at which point
// these become real conflicts. Easier to reserve them now.
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'admin',
  'api',
  'app',
  'auth',
  'beta',
  'beta-interest',
  'compliance',
  'demo',
  'demo-chat',
  'health',
  'login',
  'logout',
  'onboarding',
  'operator',
  'p',
  'public',
  'reeve',
  'reeve-tools',
  'roles',
  'settings',
  'signup',
  'staging',
  'static',
  'webhook',
  'webhooks',
  'www',
]);

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MIN_SLUG_LEN = 3;
const MAX_SLUG_LEN = 50;

export function normalizeSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export type SlugError =
  | { readonly kind: 'too_short'; readonly min: number }
  | { readonly kind: 'too_long'; readonly max: number }
  | { readonly kind: 'invalid_chars' }
  | { readonly kind: 'reserved' };

export function validateSlug(slug: string): SlugError | null {
  if (slug.length < MIN_SLUG_LEN) return { kind: 'too_short', min: MIN_SLUG_LEN };
  if (slug.length > MAX_SLUG_LEN) return { kind: 'too_long', max: MAX_SLUG_LEN };
  if (!SLUG_PATTERN.test(slug)) return { kind: 'invalid_chars' };
  if (RESERVED_SLUGS.has(slug)) return { kind: 'reserved' };
  return null;
}

// =====================================================================
// Reads
// =====================================================================

// Public read: by slug, only if published. Uses the auth pool
// because the visitor has no tenant context. The is_published
// filter is in the SQL so an unpublished row never leaves the
// DB on the public path. Hours + contact are joined in from the
// canonical tenants row, so changes anywhere in reeve flow
// straight through to /p/:slug on the very next render.
export interface PublishedProfileView {
  readonly profile: TenantPublicProfile;
  readonly tenantName: string;
  readonly hoursText: string;
  readonly contactEmail: string | null;
  readonly contactPhone: string | null;
}

export async function getPublishedProfileBySlug(
  slug: string,
): Promise<PublishedProfileView | null> {
  const pool = getAuthPool();
  const result = await pool.query<
    Row & {
      tenant_name: string;
      tenant_hours_text: string;
      tenant_contact_email: string | null;
      tenant_contact_phone: string | null;
    }
  >(
    `SELECT p.id, p.tenant_id, p.slug, p.tagline, p.description,
            p.services, p.faqs, p.is_published, p.onboarding_banner_dismissed,
            p.created_at, p.updated_at,
            t.name AS tenant_name,
            t.hours_text AS tenant_hours_text,
            t.contact_email AS tenant_contact_email,
            t.contact_phone AS tenant_contact_phone
       FROM tenant_public_profiles p
       JOIN tenants t ON t.id = p.tenant_id
      WHERE p.slug = $1 AND p.is_published = true
      LIMIT 1`,
    [slug],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    profile: rowTo(row),
    tenantName: row.tenant_name,
    hoursText: row.tenant_hours_text,
    contactEmail: row.tenant_contact_email,
    contactPhone: row.tenant_contact_phone,
  };
}

// Owner read: by tenant. Returns null when no profile row exists
// yet (operator hasn't visited the editor).
export async function getProfileByTenant(
  tenantId: TenantId,
): Promise<TenantPublicProfile | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, slug, tagline, description,
              services, faqs, is_published, onboarding_banner_dismissed,
              created_at, updated_at
         FROM tenant_public_profiles
        WHERE tenant_id = $1
        LIMIT 1`,
      [tenantId],
    );
    const row = result.rows[0];
    return row ? rowTo(row) : null;
  });
}

// =====================================================================
// Writes
// =====================================================================

export interface UpsertProfileArgs {
  readonly slug: string;
  readonly tagline?: string;
  readonly description?: string;
  readonly services?: readonly PublicService[];
  readonly faqs?: readonly PublicFaq[];
  // When true, also marks onboarding_banner_dismissed=true so the
  // "drafted from your vertical" hint disappears. Operator's
  // explicit save sets this; the seeder does NOT (it leaves the
  // banner visible until the operator engages with the draft).
  readonly dismissOnboardingBanner?: boolean;
}

export class SlugTakenError extends Error {
  constructor(slug: string) {
    super(`slug '${slug}' is already taken`);
    this.name = 'SlugTakenError';
  }
}

export async function upsertProfile(
  tenantId: TenantId,
  args: UpsertProfileArgs,
): Promise<TenantPublicProfile> {
  return withTenant(tenantId, async (client) => {
    try {
      // The banner-dismissed flag is preserved across upserts unless
      // the caller explicitly asks to dismiss. The seeder calls this
      // without `dismissOnboardingBanner`, so the seeded row stays at
      // its default FALSE; the operator's first explicit save passes
      // `dismissOnboardingBanner: true` and flips it.
      const dismissBanner = args.dismissOnboardingBanner === true;
      const result = await client.query<Row>(
        `INSERT INTO tenant_public_profiles
           (tenant_id, slug, tagline, description,
            services, faqs, onboarding_banner_dismissed, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, now())
         ON CONFLICT (tenant_id) DO UPDATE SET
           slug = EXCLUDED.slug,
           tagline = EXCLUDED.tagline,
           description = EXCLUDED.description,
           services = EXCLUDED.services,
           faqs = EXCLUDED.faqs,
           onboarding_banner_dismissed =
               tenant_public_profiles.onboarding_banner_dismissed
                 OR EXCLUDED.onboarding_banner_dismissed,
           updated_at = now()
         RETURNING id, tenant_id, slug, tagline, description,
                   services, faqs, is_published, onboarding_banner_dismissed,
                   created_at, updated_at`,
        [
          tenantId,
          args.slug,
          args.tagline ?? '',
          args.description ?? '',
          JSON.stringify(args.services ?? []),
          JSON.stringify(args.faqs ?? []),
          dismissBanner,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error('upsert tenant_public_profile returned no row');
      return rowTo(row);
    } catch (err) {
      // 23505 = unique_violation. Two ways this fires here: a slug
      // collision against another tenant (the slug-unique index) or
      // a re-entrant tenant-id collision (impossible given the
      // ON CONFLICT). The second is structurally guarded against;
      // the first is the user-facing error we want to translate.
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: string }).code === '23505'
      ) {
        throw new SlugTakenError(args.slug);
      }
      throw err;
    }
  });
}

// Explicit dismissal — flipped by the operator clicking the
// banner's close affordance. Idempotent. Returns null when no
// profile row exists yet.
export async function dismissOnboardingBanner(
  tenantId: TenantId,
): Promise<TenantPublicProfile | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE tenant_public_profiles
          SET onboarding_banner_dismissed = TRUE, updated_at = now()
        WHERE tenant_id = $1
        RETURNING id, tenant_id, slug, tagline, description,
                  services, faqs, is_published, onboarding_banner_dismissed,
                  created_at, updated_at`,
      [tenantId],
    );
    const row = result.rows[0];
    return row ? rowTo(row) : null;
  });
}

export async function setProfilePublished(
  tenantId: TenantId,
  isPublished: boolean,
): Promise<TenantPublicProfile> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE tenant_public_profiles
          SET is_published = $1, updated_at = now()
        WHERE tenant_id = $2
        RETURNING id, tenant_id, slug, tagline, description,
                  services, faqs, is_published, onboarding_banner_dismissed,
                  created_at, updated_at`,
      [isPublished, tenantId],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`no public profile exists for tenant ${tenantId}`);
    return rowTo(row);
  });
}

// Default slug suggestion derived from a tenant's display name.
// Operator can edit; this is just the seed.
export function suggestSlug(tenantName: string): string {
  return normalizeSlug(tenantName).slice(0, MAX_SLUG_LEN);
}
