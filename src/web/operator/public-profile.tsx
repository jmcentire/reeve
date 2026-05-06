// Owner-only editor for the public profile rendered at /p/:slug.
// Mirrors the slice-#3 prefs section pattern: HTMX form, server-
// rendered, full-page reloads on save. Services + FAQs are
// edited as line-separated lists for v0 — operator types one per
// line in "Name — Description" format; the route splits + persists.
//
// Authorization: owner only. The persistence layer accepts a write
// from any tenant context, so the route gate is the only line of
// defense for "not the owner can edit this" — keep the check
// here. (Other roles can still see the page exists but only the
// owner can mutate; we render a read-only summary for non-owners.)

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { Tenant } from '../../domain/types.js';
import { getVertical } from '../../domain/vertical-catalog.js';
import { logger } from '../../observability/logger.js';
import {
  RESERVED_SLUGS,
  SlugTakenError,
  type TenantPublicProfile,
  dismissOnboardingBanner,
  getProfileByTenant,
  normalizeSlug,
  setProfilePublished,
  suggestSlug,
  upsertProfile,
  validateSlug,
} from '../../persistence/tenant-public-profiles.js';
import { getTenantById, setTenantPublicContact } from '../../persistence/tenants.js';
import { requireAuth } from '../auth/middleware.js';

export interface PublicProfileRoutesConfig {
  readonly baseUrl: string;
}

export function operatorPublicProfileRoutes(config: PublicProfileRoutesConfig): Hono {
  const app = new Hono();

  app.get('/operator/settings/public-profile', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    const [profile, tenant] = await Promise.all([
      getProfileByTenant(auth.tenantId),
      getTenantById(auth.tenantId),
    ]);
    const slugSeed = profile?.slug ?? suggestSlug(tenant?.name ?? 'reeve-tenant');
    return c.html(
      <ProfileEditPage
        profile={profile}
        tenant={tenant}
        slugSeed={slugSeed}
        baseUrl={config.baseUrl}
      />,
    );
  });

  app.post('/operator/settings/public-profile', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    const form = await c.req.formData();
    const rawSlug = (form.get('slug') ?? '').toString();
    const slug = normalizeSlug(rawSlug);
    const slugErr = validateSlug(slug);
    if (slugErr) {
      return c.html(
        <EditFormSection
          profile={await getProfileByTenant(auth.tenantId)}
          tenant={await getTenantById(auth.tenantId)}
          slugSeed={slug || rawSlug}
          baseUrl={config.baseUrl}
          banner={{ kind: 'error', text: slugErrorMessage(slugErr) }}
        />,
      );
    }

    const tagline = (form.get('tagline') ?? '').toString().trim();
    const description = (form.get('description') ?? '').toString().trim();
    const hoursText = (form.get('hours_text') ?? '').toString().trim();
    const services = parseServicesField((form.get('services') ?? '').toString());
    const faqs = parseFaqsField((form.get('faqs') ?? '').toString());
    const contactEmail = nullable(form.get('contact_email'));
    const contactPhone = nullable(form.get('contact_phone'));

    try {
      // Two writes in sequence: page-specific authored content goes
      // to tenant_public_profiles; canonical hours + contact go to
      // tenants so any other surface (and the public render itself)
      // sees the change immediately. If the tenant write fails after
      // the profile write succeeded, the operator just resaves —
      // the operations are idempotent.
      await upsertProfile(auth.tenantId, {
        slug,
        tagline,
        description,
        services,
        faqs,
        // Explicit save dismisses the "drafted from your vertical"
        // banner — the operator engaged with the draft.
        dismissOnboardingBanner: true,
      });
      await setTenantPublicContact(auth.tenantId, {
        hoursText,
        contactEmail,
        contactPhone,
      });
    } catch (err) {
      if (err instanceof SlugTakenError) {
        return c.html(
          <EditFormSection
            profile={await getProfileByTenant(auth.tenantId)}
            tenant={await getTenantById(auth.tenantId)}
            slugSeed={slug}
            baseUrl={config.baseUrl}
            banner={{
              kind: 'error',
              text: 'That slug is already taken. Try a different one.',
            }}
          />,
        );
      }
      logger.error(
        {
          tenantId: auth.tenantId,
          err: err instanceof Error ? err.message : String(err),
        },
        'public profile save failed',
      );
      return c.html(
        <EditFormSection
          profile={await getProfileByTenant(auth.tenantId)}
          tenant={await getTenantById(auth.tenantId)}
          slugSeed={slug}
          baseUrl={config.baseUrl}
          banner={{ kind: 'error', text: 'Could not save. Try again.' }}
        />,
      );
    }
    const [freshProfile, freshTenant] = await Promise.all([
      getProfileByTenant(auth.tenantId),
      getTenantById(auth.tenantId),
    ]);
    return c.html(
      <EditFormSection
        profile={freshProfile}
        tenant={freshTenant}
        slugSeed={slug}
        baseUrl={config.baseUrl}
        banner={{ kind: 'success', text: 'Saved.' }}
      />,
    );
  });

  app.post('/operator/settings/public-profile/dismiss-banner', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    await dismissOnboardingBanner(auth.tenantId);
    const [freshProfile, freshTenant] = await Promise.all([
      getProfileByTenant(auth.tenantId),
      getTenantById(auth.tenantId),
    ]);
    return c.html(
      <EditFormSection
        profile={freshProfile}
        tenant={freshTenant}
        slugSeed={freshProfile?.slug ?? ''}
        baseUrl={config.baseUrl}
      />,
    );
  });

  app.post('/operator/settings/public-profile/publish', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    const form = await c.req.formData();
    const wantPublished = form.get('action') === 'publish';
    try {
      await setProfilePublished(auth.tenantId, wantPublished);
    } catch (err) {
      logger.warn(
        {
          tenantId: auth.tenantId,
          err: err instanceof Error ? err.message : String(err),
        },
        'public profile publish toggle failed',
      );
      return c.html(
        <EditFormSection
          profile={await getProfileByTenant(auth.tenantId)}
          tenant={await getTenantById(auth.tenantId)}
          slugSeed=""
          baseUrl={config.baseUrl}
          banner={{
            kind: 'error',
            text: 'Save the profile first; you can publish after.',
          }}
        />,
      );
    }
    const [freshProfile, freshTenant] = await Promise.all([
      getProfileByTenant(auth.tenantId),
      getTenantById(auth.tenantId),
    ]);
    return c.html(
      <EditFormSection
        profile={freshProfile}
        tenant={freshTenant}
        slugSeed={freshProfile?.slug ?? ''}
        baseUrl={config.baseUrl}
        banner={{
          kind: 'success',
          text: wantPublished ? 'Published.' : 'Unpublished.',
        }}
      />,
    );
  });

  return app;
}

// =====================================================================
// Helpers (parsing form fields)
// =====================================================================

function nullable(v: FormDataEntryValue | null): string | null {
  if (v === null) return null;
  const s = v.toString().trim();
  return s.length > 0 ? s : null;
}

// Services field: one per line, "Name — Description" or "Name -
// Description" or just "Name". An em-dash, en-dash, hyphen, or
// colon all split.
function parseServicesField(
  raw: string,
): readonly { readonly name: string; readonly description: string }[] {
  const out: { name: string; description: string }[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const m = trimmed.match(/^(.+?)\s*[—–:\-]\s*(.+)$/);
    if (m?.[1] && m[2]) {
      out.push({ name: m[1].trim(), description: m[2].trim() });
    } else {
      out.push({ name: trimmed, description: '' });
    }
  }
  return out;
}

// FAQs field: lines of "Q: question / A: answer", or paragraphs
// separated by blank lines where odd lines are questions and even
// are answers. Use the more forgiving "Q:/A:" prefix-pair shape.
function parseFaqsField(
  raw: string,
): readonly { readonly question: string; readonly answer: string }[] {
  const out: { question: string; answer: string }[] = [];
  // Split on blank lines; pair each block as question/answer
  // when the block has lines starting with Q: and A:.
  const blocks = raw
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
  for (const block of blocks) {
    const qm = block.match(/^Q\s*[:.]\s*(.+?)\s*\n+\s*A\s*[:.]\s*(.+)$/s);
    if (qm?.[1] && qm[2]) {
      out.push({ question: qm[1].trim(), answer: qm[2].trim() });
      continue;
    }
    // Fallback: first line is the question, the rest is the answer.
    const lines = block.split('\n');
    const first = lines[0]?.trim() ?? '';
    const rest = lines.slice(1).join('\n').trim();
    if (first.length > 0 && rest.length > 0) {
      out.push({ question: first, answer: rest });
    }
  }
  return out;
}

function slugErrorMessage(err: NonNullable<ReturnType<typeof validateSlug>>): string {
  switch (err.kind) {
    case 'too_short':
      return `Slug needs at least ${err.min} characters.`;
    case 'too_long':
      return `Slug can be at most ${err.max} characters.`;
    case 'invalid_chars':
      return 'Slug can use a-z, 0-9, and hyphens only.';
    case 'reserved':
      return 'That slug is reserved; pick a different one.';
  }
}

// =====================================================================
// Rendering
// =====================================================================

const NotPermitted: FC = () => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Not permitted</title>
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <h1 class="text-xl font-semibold">Owner-only</h1>
        <p class="mt-2 text-sm text-stone-700">
          The public profile is configured by your tenant's owner. Ask them to publish or update the
          page.
        </p>
        <p class="mt-3 text-sm">
          <a class="underline" href="/operator/dashboard">
            ← back to dashboard
          </a>
        </p>
      </main>
    </body>
  </html>
);

interface ProfileEditPageProps {
  readonly profile: TenantPublicProfile | null;
  readonly tenant: Tenant | null;
  readonly slugSeed: string;
  readonly baseUrl: string;
}

const ProfileEditPage: FC<ProfileEditPageProps> = ({ profile, tenant, slugSeed, baseUrl }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Public profile · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@1.9.10" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-2xl p-8">
        <header class="mb-6 flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">Public profile</h1>
          <a class="text-sm text-stone-500 hover:underline" href="/operator/dashboard">
            ← dashboard
          </a>
        </header>
        <p class="mb-6 text-sm text-stone-600">
          A small landing page Reeve hosts for your business at <code>/p/your-slug</code>. Designed
          to be readable both for humans (browsers) and for AI agents (Schema.org JSON-LD +
          llms.txt). The page only goes live when you publish it; until then this is a draft.
        </p>
        <section id="public-profile-form">
          <EditFormSection
            profile={profile}
            tenant={tenant}
            slugSeed={slugSeed}
            baseUrl={baseUrl}
          />
        </section>
      </main>
    </body>
  </html>
);

interface EditFormProps {
  readonly profile: TenantPublicProfile | null;
  readonly tenant: Tenant | null;
  readonly slugSeed: string;
  readonly baseUrl: string;
  readonly banner?: { readonly kind: 'success' | 'error'; readonly text: string };
}

const EditFormSection: FC<EditFormProps> = ({ profile, tenant, slugSeed, baseUrl, banner }) => {
  const isPublished = profile?.isPublished ?? false;
  const slugValue = profile?.slug ?? slugSeed;
  const servicesValue =
    profile?.services
      .map((s) => (s.description ? `${s.name} — ${s.description}` : s.name))
      .join('\n') ?? '';
  const faqsValue = profile?.faqs.map((f) => `Q: ${f.question}\nA: ${f.answer}`).join('\n\n') ?? '';
  const reservedExample = Array.from(RESERVED_SLUGS).slice(0, 5).join(', ');
  // Show the "drafted from your vertical" hint only when the
  // operator has both a profile (it was seeded) and a vertical
  // assigned, AND has not yet dismissed the banner.
  const verticalArchetype = tenant?.verticalId ? (getVertical(tenant.verticalId) ?? null) : null;
  const showOnboardingBanner =
    profile !== null && !profile.onboardingBannerDismissed && verticalArchetype !== null;
  return (
    <div class="space-y-6">
      {showOnboardingBanner ? (
        <div class="rounded border border-amber-200 bg-amber-50 p-4 text-sm">
          <div class="flex items-start justify-between gap-3">
            <div>
              <p class="font-medium text-amber-900">
                Drafted from the {verticalArchetype.label} template.
              </p>
              <p class="mt-1 text-amber-800">
                We pre-filled this page based on the business type you described during onboarding.
                Edit anything that doesn't fit. Saving any change dismisses this hint.
              </p>
            </div>
            <form
              hx-post="/operator/settings/public-profile/dismiss-banner"
              hx-target="#public-profile-form"
              hx-swap="innerHTML"
              class="shrink-0"
            >
              <button
                type="submit"
                aria-label="Dismiss this hint"
                class="rounded border border-amber-300 bg-white px-2 py-1 text-xs text-amber-900 hover:bg-amber-100"
              >
                Dismiss
              </button>
            </form>
          </div>
        </div>
      ) : null}
      {banner ? (
        <div
          class={
            banner.kind === 'success'
              ? 'rounded border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800'
              : 'rounded border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800'
          }
        >
          {banner.text}
        </div>
      ) : null}
      <form
        class="space-y-4"
        hx-post="/operator/settings/public-profile"
        hx-target="#public-profile-form"
        hx-swap="innerHTML"
      >
        <div>
          <label class="block text-sm font-medium" for="slug">
            Slug
          </label>
          <p class="text-xs text-stone-500">
            Lowercase letters, digits, and hyphens. Reserved: {reservedExample}…
          </p>
          <div class="mt-1 flex items-center gap-2">
            <span class="text-sm text-stone-500">{baseUrl}/p/</span>
            <input
              id="slug"
              name="slug"
              required
              minLength={3}
              maxLength={50}
              value={slugValue}
              class="flex-1 rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            />
          </div>
        </div>
        <div>
          <label class="block text-sm font-medium" for="tagline">
            Tagline
          </label>
          <input
            id="tagline"
            name="tagline"
            value={profile?.tagline ?? ''}
            maxLength={160}
            class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            placeholder="One line. Renders under the page title and in the page metadata."
          />
        </div>
        <div>
          <label class="block text-sm font-medium" for="description">
            About
          </label>
          <textarea
            id="description"
            name="description"
            rows={5}
            class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            placeholder="A few sentences about the business — what you do, who you serve."
          >
            {profile?.description ?? ''}
          </textarea>
        </div>
        <div>
          <label class="block text-sm font-medium" for="hours_text">
            Hours
          </label>
          <input
            id="hours_text"
            name="hours_text"
            value={tenant?.hoursText ?? ''}
            class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            placeholder="Mon-Fri 8am-5pm, Sat 9am-2pm"
          />
          <p class="mt-1 text-xs text-stone-500">
            Stored at the business level. Editing here updates anywhere reeve shows your hours.
          </p>
        </div>
        <div>
          <label class="block text-sm font-medium" for="services">
            Services (one per line)
          </label>
          <p class="text-xs text-stone-500">
            Format: <code>Name — short description</code>. Description optional.
          </p>
          <textarea
            id="services"
            name="services"
            rows={5}
            class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 font-mono text-xs"
            placeholder={
              'Drain cleaning — same-day service in most cases\nWater heater install — tanked + tankless\nLeak repair'
            }
          >
            {servicesValue}
          </textarea>
        </div>
        <div>
          <label class="block text-sm font-medium" for="faqs">
            FAQ (Q:/A: pairs, blank-line between)
          </label>
          <p class="text-xs text-stone-500">
            Each entry is two lines starting with <code>Q:</code> and <code>A:</code>. Paragraphs
            separated by blank lines.
          </p>
          <textarea
            id="faqs"
            name="faqs"
            rows={6}
            class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 font-mono text-xs"
            placeholder={
              'Q: Do you do emergency calls?\nA: Yes, until 9pm. Surcharge after hours.\n\nQ: How fast can you come out?\nA: Same-day for most calls in our service area.'
            }
          >
            {faqsValue}
          </textarea>
        </div>
        <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label class="block text-sm font-medium" for="contact_email">
              Contact email
            </label>
            <input
              id="contact_email"
              name="contact_email"
              type="email"
              value={tenant?.contactEmail ?? ''}
              class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            />
          </div>
          <div>
            <label class="block text-sm font-medium" for="contact_phone">
              Contact phone
            </label>
            <input
              id="contact_phone"
              name="contact_phone"
              value={tenant?.contactPhone ?? ''}
              class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
            />
          </div>
        </div>
        <div class="flex items-center gap-3">
          <button
            type="submit"
            class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
          >
            Save
          </button>
          {profile ? (
            <a
              href={`/p/${profile.slug}`}
              class="text-sm text-stone-500 hover:underline"
              target="_blank"
              rel="noreferrer"
            >
              Preview /p/{profile.slug} ↗
            </a>
          ) : null}
        </div>
      </form>

      {profile ? (
        <form
          hx-post="/operator/settings/public-profile/publish"
          hx-target="#public-profile-form"
          hx-swap="innerHTML"
          class="rounded border border-stone-200 bg-white p-4"
        >
          <p class="text-sm font-medium">
            Status:{' '}
            <span class={isPublished ? 'text-emerald-700' : 'text-stone-500'}>
              {isPublished ? 'Published' : 'Draft'}
            </span>
          </p>
          <p class="mt-1 text-xs text-stone-600">
            {isPublished
              ? `Live at ${baseUrl}/p/${profile.slug}. Search engines + LLMs may have it indexed.`
              : 'Not visible at the public URL until you publish.'}
          </p>
          <button
            type="submit"
            name="action"
            value={isPublished ? 'unpublish' : 'publish'}
            class={
              isPublished
                ? 'mt-3 rounded border border-stone-300 bg-white px-3 py-1 text-sm font-medium hover:bg-stone-100'
                : 'mt-3 rounded bg-emerald-700 px-3 py-1 text-sm font-medium text-white hover:bg-emerald-800'
            }
          >
            {isPublished ? 'Unpublish' : 'Publish'}
          </button>
        </form>
      ) : null}
    </div>
  );
};
