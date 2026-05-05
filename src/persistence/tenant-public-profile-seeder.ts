// Seeds a draft tenant_public_profile from a vertical archetype.
// Called from the onboarder agent's recordServices step (where the
// vertical is detected) to convert "the operator told us they're
// a plumber" into "there's a publishable starter page they can
// edit and ship."
//
// Idempotency contract: only seeds when no tenant_public_profiles
// row exists for the tenant. Re-running step 2 — even with a
// different detected vertical — does NOT clobber operator edits.
// Operators who want a fresh seed wipe the profile in the editor;
// future v1.5 ships an explicit "re-seed" affordance.
//
// Default-derivation policy: a vertical archetype MAY override
// defaultTagline / defaultDescription / defaultFaqs. When absent,
// this module derives sensible defaults from the existing fields
// (label, description, typicalServices) plus generic FAQ stubs.
// Result: every vertical seeds a non-empty profile, including the
// general_services catch-all.
//
// Slug allocation: starts from suggestSlug(tenant.name); on
// collision, retries with a 4-char hex suffix up to 3 attempts.
// On the rare 4th failure (two tenants both literally named the
// same thing AND both 4-char suffixes already taken — vanishing
// probability), throws and lets the operator pick manually.

import { getVertical } from '../domain/vertical-catalog.js';
import type { VerticalArchetype, VerticalFaq } from '../domain/vertical-catalog.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { createTicket } from './tickets.js';
import { getTenantById } from './tenants.js';
import {
  type TenantPublicProfile,
  SlugTakenError,
  getProfileByTenant,
  normalizeSlug,
  suggestSlug,
  upsertProfile,
} from './tenant-public-profiles.js';

const FALLBACK_VERTICAL_ID = 'general_services';
const SLUG_RETRY_ATTEMPTS = 3;

export interface SeedFromVerticalResult {
  // The seeded profile, or the existing one when the precondition
  // (no profile yet) wasn't met.
  readonly profile: TenantPublicProfile;
  // What actually happened — useful for the caller's logging and
  // for tests.
  readonly action: 'seeded' | 'already_exists' | 'fell_back_to_general';
  // The vertical id we ultimately used for the seed payload. Falls
  // back to 'general_services' when the requested id is not in the
  // catalog.
  readonly verticalIdUsed: string;
}

export interface SeedFromVerticalOptions {
  // When true, file a low-priority tenant_tickets row noting the
  // fallback so the operator sees an explicit "we couldn't match
  // your business type exactly" notice and product gets a signal.
  // Defaults to true. Tests can disable to keep ticket tables
  // clean.
  readonly recordFallbackTicket?: boolean;
}

export async function seedPublicProfileFromVertical(
  tenantId: TenantId,
  requestedVerticalId: string,
  options: SeedFromVerticalOptions = {},
): Promise<SeedFromVerticalResult> {
  // Idempotent — never clobber operator edits.
  const existing = await getProfileByTenant(tenantId);
  if (existing) {
    return {
      profile: existing,
      action: 'already_exists',
      verticalIdUsed: requestedVerticalId,
    };
  }

  let archetype = getVertical(requestedVerticalId);
  let fellBack = false;
  if (!archetype) {
    fellBack = true;
    archetype = getVertical(FALLBACK_VERTICAL_ID);
    if (!archetype) {
      // The catalog is malformed — general_services is missing.
      // This is a programming error, not a runtime branch.
      throw new Error(
        `vertical-catalog is missing the '${FALLBACK_VERTICAL_ID}' fallback`,
      );
    }
  }

  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new Error(`tenant ${tenantId} not found`);

  const slug = await allocateSlug(tenant.name, tenantId);
  const profile = await upsertProfile(tenantId, {
    slug,
    tagline: archetype.defaultTagline ?? deriveTagline(archetype),
    description: archetype.defaultDescription ?? deriveDescription(archetype),
    services: archetype.typicalServices.map((name) => ({
      name,
      description: '',
    })),
    faqs: (archetype.defaultFaqs ?? deriveFaqs(archetype)).map((f) => ({
      question: f.question,
      answer: f.answer,
    })),
  });

  if (fellBack && options.recordFallbackTicket !== false) {
    await fileVerticalFallbackTicket(tenantId, requestedVerticalId).catch((err) => {
      // The ticket is a breadcrumb, not load-bearing. Logging
      // suffices if the ticket layer breaks for any reason.
      logger.warn(
        {
          tenantId,
          requestedVerticalId,
          err: err instanceof Error ? err.message : String(err),
        },
        'seedPublicProfileFromVertical: fallback ticket creation failed',
      );
    });
  }

  return {
    profile,
    action: fellBack ? 'fell_back_to_general' : 'seeded',
    verticalIdUsed: archetype.id,
  };
}

// =====================================================================
// Slug allocation with collision retry
// =====================================================================

async function allocateSlug(tenantName: string, tenantId: TenantId): Promise<string> {
  const seed = suggestSlug(tenantName);
  // suggestSlug guards against the empty case by returning at least
  // the first letter of the tenant name; if that's somehow still
  // empty (test fixture with a numeric name, etc.) fall back to a
  // tenant-id-based slug so we never throw on a degenerate name.
  const base = seed.length >= 3 ? seed : `tenant-${tenantId.slice(0, 8)}`;

  // Try the bare slug first.
  if (await tryUpsertWithSlug(tenantId, base)) return base;

  // Retry with hex suffixes.
  for (let attempt = 0; attempt < SLUG_RETRY_ATTEMPTS; attempt += 1) {
    const suffix = randomHexSuffix();
    const candidate = normalizeSlug(`${base}-${suffix}`);
    if (await tryUpsertWithSlug(tenantId, candidate)) return candidate;
  }

  throw new Error(
    `seedPublicProfileFromVertical: could not allocate a unique slug starting from '${base}' after ${SLUG_RETRY_ATTEMPTS} retries`,
  );
}

// Probes whether a slug is available without committing the seed —
// since upsertProfile would write content we don't actually want
// yet on a successful probe. We approximate by attempting a
// minimal upsert; if it succeeds, the slug is ours. The seeder
// then immediately re-upserts with the full content above. The
// minimal probe is harmless because (a) tenant_public_profiles is
// scoped to one row per tenant, so re-upserts are idempotent, and
// (b) the minimal probe lands an empty draft which the seeder
// overwrites in the same logical operation.
async function tryUpsertWithSlug(tenantId: TenantId, slug: string): Promise<boolean> {
  try {
    await upsertProfile(tenantId, { slug });
    return true;
  } catch (err) {
    if (err instanceof SlugTakenError) return false;
    throw err;
  }
}

function randomHexSuffix(): string {
  // 4 hex chars = 65k possibilities; collision after the base name
  // is already taken once is statistically negligible at our scale.
  return Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0');
}

// =====================================================================
// Derivation defaults — used when an archetype omits explicit overrides
// =====================================================================

function deriveTagline(archetype: VerticalArchetype): string {
  // The vertical's existing one-line description tends to lead with
  // operator-jargon ("Mobile residential plumbing; emergency-eligible;
  // parts-plus-labor pricing") which is fine as a tagline placeholder
  // for the operator to replace. Empty string would feel barren.
  return archetype.description || `${archetype.label} services.`;
}

function deriveDescription(archetype: VerticalArchetype): string {
  const services = archetype.typicalServices.slice(0, 5).join(', ');
  if (services.length > 0) {
    return `${archetype.label} services — ${services}, and more. Edit this description to make it your own.`;
  }
  return `${archetype.label} services in your area. Edit this description to make it your own.`;
}

const GENERIC_FAQS: readonly VerticalFaq[] = [
  {
    question: 'What are your hours?',
    answer:
      'Edit this answer to reflect when you take calls. Hours configured in your settings appear automatically on this page.',
  },
  {
    question: 'How do I reach you?',
    answer:
      'Edit this answer with the best way for new customers to get in touch. Phone and email from your settings appear automatically on this page.',
  },
];

function deriveFaqs(archetype: VerticalArchetype): readonly VerticalFaq[] {
  // Future: distill from commonOperatorPolicies or canonicalScenario.
  // For MVP, a generic stub is enough — the operator edits or wipes.
  void archetype;
  return GENERIC_FAQS;
}

// =====================================================================
// Fallback ticket — operator-visible breadcrumb
// =====================================================================

async function fileVerticalFallbackTicket(
  tenantId: TenantId,
  attemptedVerticalId: string,
): Promise<void> {
  await createTicket(tenantId, {
    title: 'We used a generic template for your business type',
    description: [
      `When we drafted your public page, we couldn't match the business type "${attemptedVerticalId}" to one of our templates, so we used a generic services template instead.`,
      '',
      'Your public page still works — you can edit it at /operator/settings/public-profile to make the copy your own.',
      '',
      'If you would like us to add a template specifically for your kind of business, reply to this ticket with a few sentences describing what you do.',
    ].join('\n'),
    priority: 'low',
  });
}
