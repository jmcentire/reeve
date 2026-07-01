// Public tenant-profile route. Two endpoints:
//   GET /p/:slug           server-rendered HTML + JSON-LD
//   GET /p/:slug/llms.txt  plain-text agent summary
//
// No auth; the visitor has no tenant context. The persistence
// layer's getPublishedProfileBySlug uses the auth pool and
// filters is_published=true so unpublished slugs return 404
// regardless of who asks.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { getPublishedProfileBySlug } from '../../persistence/tenant-public-profiles.js';
import type { TenantPublicProfile } from '../../persistence/tenant-public-profiles.js';
import { renderJsonLd, renderLlmsTxt } from './profile-render.js';

export interface PublicProfileRoutesConfig {
  readonly baseUrl: string;
}

export function publicProfileRoutes(config: PublicProfileRoutesConfig): Hono {
  const app = new Hono();

  app.get('/p/:slug', async (c) => {
    const slug = c.req.param('slug').toLowerCase();
    const found = await getPublishedProfileBySlug(slug);
    if (!found) {
      return c.html(<NotFoundPage />, 404);
    }
    const jsonLd = renderJsonLd({
      profile: found.profile,
      tenantName: found.tenantName,
      hoursText: found.hoursText,
      contactEmail: found.contactEmail,
      contactPhone: found.contactPhone,
      baseUrl: config.baseUrl,
    });
    // Cache friendly: agents + crawlers get a clear signal that
    // this is stable for a few minutes; the next-publish cycle
    // refreshes it. Personal browsers see the same cache.
    c.header('Cache-Control', 'public, max-age=300, must-revalidate');
    return c.html(
      <ProfilePage
        profile={found.profile}
        tenantName={found.tenantName}
        hoursText={found.hoursText}
        contactEmail={found.contactEmail}
        contactPhone={found.contactPhone}
        baseUrl={config.baseUrl}
        jsonLd={jsonLd}
      />,
    );
  });

  app.get('/p/:slug/llms.txt', async (c) => {
    const slug = c.req.param('slug').toLowerCase();
    const found = await getPublishedProfileBySlug(slug);
    if (!found) return c.text('not found', 404);
    const body = renderLlmsTxt({
      profile: found.profile,
      tenantName: found.tenantName,
      hoursText: found.hoursText,
      contactEmail: found.contactEmail,
      contactPhone: found.contactPhone,
      baseUrl: config.baseUrl,
    });
    c.header('Content-Type', 'text/plain; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=300, must-revalidate');
    return c.body(body);
  });

  return app;
}

// =====================================================================
// Rendering
// =====================================================================

interface ProfilePageProps {
  readonly profile: TenantPublicProfile;
  readonly tenantName: string;
  readonly hoursText: string;
  readonly contactEmail: string | null;
  readonly contactPhone: string | null;
  readonly baseUrl: string;
  readonly jsonLd: string;
}

const ProfilePage: FC<ProfilePageProps> = ({
  profile,
  tenantName,
  hoursText,
  contactEmail,
  contactPhone,
  baseUrl,
  jsonLd,
}) => {
  const canonicalUrl = `${baseUrl}/p/${profile.slug}`;
  const pageDescription =
    profile.tagline ||
    truncate(profile.description, 160) ||
    `${tenantName} — find services, hours, and contact information.`;
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${tenantName}${profile.tagline ? ` — ${profile.tagline}` : ''}`}</title>
        <meta name="description" content={pageDescription} />
        <link rel="canonical" href={canonicalUrl} />
        <meta property="og:title" content={tenantName} />
        <meta property="og:description" content={pageDescription} />
        <meta property="og:url" content={canonicalUrl} />
        <meta property="og:type" content="website" />
        <meta name="twitter:card" content="summary" />
        <link
          rel="alternate"
          type="text/plain"
          href={`${canonicalUrl}/llms.txt`}
          title="llms.txt"
        />
        <script src="https://cdn.tailwindcss.com" />
        {/* dangerouslySetInnerHTML keeps the JSON-LD literal — Hono's JSX
            escapes children by default, which would corrupt the schema.
            jsonLd is script-context-escaped by renderJsonLd (< > & U+2028
            U+2029 are emitted as \\uXXXX), so operator-authored fields
            cannot break out of this inline <script> element. */}
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: jsonLd is script-context-escaped by renderJsonLd; operator fields cannot break out of the <script> */}
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
      </head>
      <body class="bg-stone-50 text-stone-900 font-sans">
        <main class="mx-auto max-w-2xl p-8">
          <header class="mb-8">
            <h1 class="text-3xl font-semibold">{tenantName}</h1>
            {profile.tagline ? <p class="mt-2 text-lg text-stone-700">{profile.tagline}</p> : null}
          </header>

          {profile.description ? (
            <section class="mb-8">
              <h2 class="text-lg font-medium mb-2">About</h2>
              <p class="whitespace-pre-wrap text-stone-800 leading-relaxed">
                {profile.description}
              </p>
            </section>
          ) : null}

          {profile.services.length > 0 ? (
            <section class="mb-8">
              <h2 class="text-lg font-medium mb-3">Services</h2>
              <ul class="space-y-3">
                {profile.services.map((s) => (
                  <li key={s.name} class="rounded border border-stone-200 bg-white p-4">
                    <p class="font-medium">{s.name}</p>
                    {s.description ? (
                      <p class="mt-1 text-sm text-stone-700">{s.description}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {hoursText ? (
            <section class="mb-8">
              <h2 class="text-lg font-medium mb-2">Hours</h2>
              <p class="whitespace-pre-wrap text-stone-800">{hoursText}</p>
            </section>
          ) : null}

          {profile.faqs.length > 0 ? (
            <section class="mb-8">
              <h2 class="text-lg font-medium mb-3">FAQ</h2>
              <ul class="space-y-4">
                {profile.faqs.map((f) => (
                  <li key={f.question}>
                    <p class="font-medium">{f.question}</p>
                    <p class="mt-1 whitespace-pre-wrap text-stone-700">{f.answer}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {contactEmail || contactPhone ? (
            <section class="mb-8">
              <h2 class="text-lg font-medium mb-2">Contact</h2>
              <ul class="text-stone-800">
                {contactPhone ? (
                  <li>
                    <a href={`tel:${contactPhone}`} class="underline">
                      {contactPhone}
                    </a>
                  </li>
                ) : null}
                {contactEmail ? (
                  <li>
                    <a href={`mailto:${contactEmail}`} class="underline">
                      {contactEmail}
                    </a>
                  </li>
                ) : null}
              </ul>
            </section>
          ) : null}

          <section class="mb-8">
            <a
              class="inline-block rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
              href={`${baseUrl}/book/${profile.slug}`}
            >
              Request a booking
            </a>
          </section>

          <footer class="mt-12 text-xs text-stone-400">
            <a class="underline" href={`${canonicalUrl}/llms.txt`}>
              llms.txt
            </a>
          </footer>
        </main>
      </body>
    </html>
  );
};

const NotFoundPage: FC = () => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Not found</title>
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <h1 class="text-xl font-semibold">Not found</h1>
        <p class="mt-2 text-stone-700">No public page is available at this address.</p>
      </main>
    </body>
  </html>
);

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return `${s.slice(0, n - 1).trimEnd()}…`;
}
