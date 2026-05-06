// Public customer-facing booking surface at /book/:slug.
//
// GET renders the form (server-rendered Hono JSX, Tailwind CDN).
// POST validates, runs the anti-abuse layers, calls
// submitBookingRequest, and fans out an action_needs_review
// notification (slice #3 publisher).
//
// Anti-abuse layered defenses (cheapest first), per the simulacrum
// review of the original plan:
//
//   1. Honeypot. Hidden 'website' field; non-empty submissions
//      get a silent 200 thanks page (don't tip off the bot).
//   2. Per-IP rate limit (5/hour, in-memory). Identical to
//      beta-interest's defense — the simulacrum noted that the
//      original plan's per-(slug,IP) bucket would create false
//      positives behind public WiFi / corporate NAT, so it's
//      dropped.
//   3. Per-tenant daily ceiling (50 successful submissions per
//      24h). When hit, returns 503 with "we're at capacity —
//      please call directly" instead of failing silently.
//      Surfaces the operator's contact info on the page.
//   4. Optional Cloudflare Turnstile gate behind a feature flag
//      (deferred — flagged in the plan for first occurrence of
//      scripted abuse).

import { type Context, Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { publishActionNeedsReview } from '../../notifications/action-events.js';
import type { NotificationPublisher } from '../../notifications/publisher.js';
import { NOOP_NOTIFICATION_PUBLISHER } from '../../notifications/publisher.js';
import { logger } from '../../observability/logger.js';
import { withTenant } from '../../persistence/tenant-context.js';
import {
  type PublicService,
  type TenantPublicProfile,
  getPublishedProfileBySlug,
} from '../../persistence/tenant-public-profiles.js';
import { type SubmitBookingArgs, submitBookingRequest } from './booking-submit.js';
import { validateBookingForm } from './booking-validate.js';

export interface PublicBookingRoutesConfig {
  readonly baseUrl: string;
  readonly notifications?: NotificationPublisher;
}

const TENANT_DAILY_CEILING = 50;

export function publicBookingRoutes(config: PublicBookingRoutesConfig): Hono {
  const app = new Hono();
  const publisher = config.notifications ?? NOOP_NOTIFICATION_PUBLISHER;

  app.get('/book/:slug', async (c) => {
    const slug = c.req.param('slug').toLowerCase();
    const found = await getPublishedProfileBySlug(slug);
    if (!found) return c.html(<NotFoundPage />, 404);
    c.header('Cache-Control', 'public, max-age=60, must-revalidate');
    return c.html(
      <BookingPage
        slug={slug}
        tenantName={found.tenantName}
        services={found.profile.services}
        contactPhone={found.contactPhone}
        contactEmail={found.contactEmail}
        baseUrl={config.baseUrl}
      />,
    );
  });

  app.get('/book/:slug/thanks', async (c) => {
    const slug = c.req.param('slug').toLowerCase();
    const found = await getPublishedProfileBySlug(slug);
    return c.html(
      <ThanksPage
        slug={slug}
        tenantName={found?.tenantName ?? 'this business'}
        contactPhone={found?.contactPhone ?? null}
        contactEmail={found?.contactEmail ?? null}
      />,
    );
  });

  app.post('/book/:slug', async (c) => {
    const slug = c.req.param('slug').toLowerCase();
    const ip = readClientIp(c);

    const found = await getPublishedProfileBySlug(slug);
    if (!found) return c.html(<NotFoundPage />, 404);

    // Per-IP rate limit. Slot exhaustion returns 429 with a
    // clear retry-after message.
    if (!checkRateLimit(ip)) {
      return c.html(
        <RateLimitedPage tenantName={found.tenantName} contactPhone={found.contactPhone} />,
        429,
      );
    }

    const formData = await c.req.formData();
    const validation = validateBookingForm({
      service: nullableField(formData.get('service')),
      preferredWindow: stringField(formData.get('preferred_window_text')),
      name: stringField(formData.get('name')),
      email: stringField(formData.get('email')),
      phone: stringField(formData.get('phone')),
      notes: stringField(formData.get('notes')),
      honeypot: stringField(formData.get('website')),
    });

    if (!validation.ok) {
      // Honeypot specifically: silent thanks (don't tip off bot).
      if (validation.errors.some((e) => e.kind === 'honeypot')) {
        return c.redirect(`/book/${slug}/thanks`, 303);
      }
      return c.html(
        <BookingPage
          slug={slug}
          tenantName={found.tenantName}
          services={found.profile.services}
          contactPhone={found.contactPhone}
          contactEmail={found.contactEmail}
          baseUrl={config.baseUrl}
          errors={validation.errors}
          submitted={readSubmittedForRedisplay(formData)}
        />,
        422,
      );
    }

    // Per-tenant daily ceiling. The simulacrum's note: silent
    // failure here would promise something we don't deliver. 503
    // with explicit "call us directly" copy is graceful degradation.
    const todayCount = await countTodaysBookingsForTenant(found.profile.tenantId);
    if (todayCount >= TENANT_DAILY_CEILING) {
      logger.warn(
        { tenantId: found.profile.tenantId, todayCount },
        'public booking ceiling hit; returning 503',
      );
      return c.html(
        <CapacityFullPage
          tenantName={found.tenantName}
          contactPhone={found.contactPhone}
          contactEmail={found.contactEmail}
        />,
        503,
      );
    }

    const v = validation.value;
    try {
      const args: SubmitBookingArgs = {
        tenantId: found.profile.tenantId,
        slug,
        serviceName: v.serviceName,
        preferredWindowText: v.preferredWindowText,
        notes: v.notes,
        contactName: v.contactName,
        contactEmail: v.contactEmail,
        contactPhoneE164: v.contactPhoneE164,
        contactPhoneRaw: v.contactPhoneRaw,
        meta: {
          ip,
          userAgent: c.req.header('user-agent') ?? null,
          referer: c.req.header('referer') ?? null,
        },
      };
      const result = await submitBookingRequest(args);
      // Fire the action_needs_review notification — slice #3
      // publisher fans out to the operators whose role can decide
      // on this category (work).
      await publishActionNeedsReview({
        publisher,
        tenantId: found.profile.tenantId,
        action: result.action,
        baseUrl: config.baseUrl,
      });
    } catch (err) {
      logger.error(
        {
          slug,
          tenantId: found.profile.tenantId,
          err: err instanceof Error ? err.message : String(err),
        },
        'public booking submission failed',
      );
      return c.html(
        <BookingPage
          slug={slug}
          tenantName={found.tenantName}
          services={found.profile.services}
          contactPhone={found.contactPhone}
          contactEmail={found.contactEmail}
          baseUrl={config.baseUrl}
          errors={[{ kind: 'oversize_field', field: 'server' }]}
          submitted={readSubmittedForRedisplay(formData)}
        />,
        500,
      );
    }
    return c.redirect(`/book/${slug}/thanks`, 303);
  });

  return app;
}

// =====================================================================
// Helpers
// =====================================================================

function nullableField(v: FormDataEntryValue | null): string | null {
  if (v === null) return null;
  const s = v.toString().trim();
  return s.length > 0 ? s : null;
}

function stringField(v: FormDataEntryValue | null): string {
  return v === null ? '' : v.toString();
}

function readClientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return c.req.header('x-real-ip') ?? '0.0.0.0';
}

interface SubmittedRedisplay {
  readonly service: string | null;
  readonly preferredWindow: string;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly notes: string;
}

function readSubmittedForRedisplay(formData: FormData): SubmittedRedisplay {
  return {
    service: nullableField(formData.get('service')),
    preferredWindow: stringField(formData.get('preferred_window_text')),
    name: stringField(formData.get('name')),
    email: stringField(formData.get('email')),
    phone: stringField(formData.get('phone')),
    notes: stringField(formData.get('notes')),
  };
}

// In-memory per-IP rate limit (5 / hour). Same shape as
// beta-interest. In-memory means it resets on deploy, which is
// acceptable for v0 — production never sees 5+ legitimate
// submissions per IP per hour.
interface RateLimitEntry {
  readonly windowStart: number;
  count: number;
}
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_PER_WINDOW = 5;
const rateLimitMap = new Map<string, RateLimitEntry>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(ip, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX_PER_WINDOW) return false;
  entry.count += 1;
  return true;
}

// Test-only reset hook so e2e tests don't fight the in-memory map
// across cases.
export function _resetBookingRateLimitForTests(): void {
  rateLimitMap.clear();
}

async function countTodaysBookingsForTenant(
  tenantId: import('../../domain/types.js').TenantId,
): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ c: string }>(
      `SELECT count(*)::text AS c
         FROM actions
        WHERE action_type = 'request_appointment'
          AND created_at > now() - interval '24 hours'`,
    );
    return Number(result.rows[0]?.c ?? '0');
  });
}

// =====================================================================
// Render
// =====================================================================

interface BookingPageProps {
  readonly slug: string;
  readonly tenantName: string;
  readonly services: readonly PublicService[];
  readonly contactPhone: string | null;
  readonly contactEmail: string | null;
  readonly baseUrl: string;
  readonly errors?: ReadonlyArray<import('./booking-validate.js').BookingValidationError>;
  readonly submitted?: SubmittedRedisplay;
}

const BookingPage: FC<BookingPageProps> = (props) => {
  const errorMap = new Map<string, string>();
  for (const err of props.errors ?? []) {
    switch (err.kind) {
      case 'missing_name':
        errorMap.set('name', 'Please share your name.');
        break;
      case 'missing_contact':
        errorMap.set('email', 'Please give us at least one way to reach you.');
        errorMap.set('phone', 'Please give us at least one way to reach you.');
        break;
      case 'invalid_email':
        errorMap.set('email', 'That email address looks malformed.');
        break;
      case 'oversize_field':
        errorMap.set(err.field, `That ${err.field} is longer than we allow. Please shorten it.`);
        break;
      case 'honeypot':
        // Never displayed; honeypot triggers silent thanks.
        break;
    }
  }
  const sub = props.submitted;
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Request a booking — {props.tenantName}</title>
        <meta name="description" content={`Request a booking with ${props.tenantName}.`} />
        <meta name="robots" content="noindex,nofollow" />
        <link rel="canonical" href={`${props.baseUrl}/book/${props.slug}`} />
        <script src="https://cdn.tailwindcss.com" />
      </head>
      <body class="bg-stone-50 text-stone-900 font-sans">
        <main class="mx-auto max-w-xl p-6">
          <header class="mb-6">
            <h1 class="text-2xl font-semibold">Request a booking with {props.tenantName}</h1>
            <p class="mt-1 text-sm text-stone-600">
              {props.tenantName} reviews each request and gets back to you. Submitting this form
              doesn't confirm a booking — it sends a request.
            </p>
          </header>
          {errorMap.size > 0 ? (
            <div class="mb-4 rounded border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
              Please fix the marked fields below.
            </div>
          ) : null}
          <form method="post" action={`/book/${props.slug}`} class="space-y-4">
            {/* Honeypot — keep label-less + hidden. Real browsers leave empty; bots fill it. */}
            <div style="position: absolute; left: -9999px; opacity: 0;" aria-hidden="true">
              <label>
                Website
                <input type="text" name="website" autocomplete="off" tabindex={-1} />
              </label>
            </div>
            <div>
              <label class="block text-sm font-medium" for="service">
                Service
              </label>
              <select
                id="service"
                name="service"
                class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
              >
                <option value="">Other / not sure</option>
                {props.services.map((s) => (
                  <option key={s.name} value={s.name} selected={sub?.service === s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label class="block text-sm font-medium" for="preferred_window_text">
                When works for you?
              </label>
              <input
                id="preferred_window_text"
                name="preferred_window_text"
                value={sub?.preferredWindow ?? ''}
                placeholder="Tue afternoon, this weekend, ASAP, …"
                class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
              />
            </div>
            <div>
              <label class="block text-sm font-medium" for="name">
                Your name
              </label>
              <input
                id="name"
                name="name"
                required
                value={sub?.name ?? ''}
                class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
              />
              {errorMap.has('name') ? (
                <p class="mt-1 text-xs text-red-700">{errorMap.get('name')}</p>
              ) : null}
            </div>
            <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div>
                <label class="block text-sm font-medium" for="email">
                  Email
                </label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  value={sub?.email ?? ''}
                  class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
                />
                {errorMap.has('email') ? (
                  <p class="mt-1 text-xs text-red-700">{errorMap.get('email')}</p>
                ) : null}
              </div>
              <div>
                <label class="block text-sm font-medium" for="phone">
                  Phone
                </label>
                <input
                  id="phone"
                  name="phone"
                  value={sub?.phone ?? ''}
                  class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
                />
                {errorMap.has('phone') ? (
                  <p class="mt-1 text-xs text-red-700">{errorMap.get('phone')}</p>
                ) : null}
              </div>
            </div>
            <p class="text-xs text-stone-500">
              At least one of email or phone is required so {props.tenantName} can reach you.
            </p>
            <div>
              <label class="block text-sm font-medium" for="notes">
                Anything else we should know?
              </label>
              <textarea
                id="notes"
                name="notes"
                rows={4}
                class="mt-1 w-full rounded border border-stone-300 bg-white px-2 py-1 text-sm"
              >
                {sub?.notes ?? ''}
              </textarea>
            </div>
            <button
              type="submit"
              class="rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
            >
              Send request
            </button>
          </form>
          {props.contactPhone || props.contactEmail ? (
            <footer class="mt-6 border-t border-stone-200 pt-4 text-sm text-stone-600">
              <p>Prefer to reach out directly?</p>
              <ul class="mt-2 space-y-1">
                {props.contactPhone ? (
                  <li>
                    <a class="underline" href={`tel:${props.contactPhone}`}>
                      {props.contactPhone}
                    </a>
                  </li>
                ) : null}
                {props.contactEmail ? (
                  <li>
                    <a class="underline" href={`mailto:${props.contactEmail}`}>
                      {props.contactEmail}
                    </a>
                  </li>
                ) : null}
              </ul>
            </footer>
          ) : null}
        </main>
      </body>
    </html>
  );
};

const ThanksPage: FC<{
  readonly slug: string;
  readonly tenantName: string;
  readonly contactPhone: string | null;
  readonly contactEmail: string | null;
}> = ({ slug, tenantName, contactPhone, contactEmail }) => {
  void slug;
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>Request received — {tenantName}</title>
        <meta name="robots" content="noindex,nofollow" />
        <script src="https://cdn.tailwindcss.com" />
      </head>
      <body class="bg-stone-50 text-stone-900 font-sans">
        <main class="mx-auto max-w-xl p-8">
          <h1 class="text-2xl font-semibold">Thanks — your request is in.</h1>
          <p class="mt-3 text-sm text-stone-700">
            {tenantName} typically gets back to booking requests within a couple business days. If
            you need something more urgent, reach out directly:
          </p>
          {contactPhone || contactEmail ? (
            <ul class="mt-3 space-y-1 text-sm">
              {contactPhone ? (
                <li>
                  Call{' '}
                  <a class="underline" href={`tel:${contactPhone}`}>
                    {contactPhone}
                  </a>
                </li>
              ) : null}
              {contactEmail ? (
                <li>
                  Email{' '}
                  <a class="underline" href={`mailto:${contactEmail}`}>
                    {contactEmail}
                  </a>
                </li>
              ) : null}
            </ul>
          ) : null}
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
      <meta name="robots" content="noindex,nofollow" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <p>No booking page is available at this address.</p>
      </main>
    </body>
  </html>
);

const RateLimitedPage: FC<{
  readonly tenantName: string;
  readonly contactPhone: string | null;
}> = ({ tenantName, contactPhone }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Slow down — {tenantName}</title>
      <meta name="robots" content="noindex,nofollow" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <h1 class="text-xl font-semibold">Too many requests right now.</h1>
        <p class="mt-3 text-sm text-stone-700">
          We're rate-limiting submissions from your network for an hour. If this is urgent,{' '}
          {contactPhone ? (
            <>
              call{' '}
              <a class="underline" href={`tel:${contactPhone}`}>
                {contactPhone}
              </a>
              .
            </>
          ) : (
            'reach out via the contact info on the public profile.'
          )}
        </p>
      </main>
    </body>
  </html>
);

const CapacityFullPage: FC<{
  readonly tenantName: string;
  readonly contactPhone: string | null;
  readonly contactEmail: string | null;
}> = ({ tenantName, contactPhone, contactEmail }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>At capacity — {tenantName}</title>
      <meta name="robots" content="noindex,nofollow" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <h1 class="text-xl font-semibold">{tenantName} is at capacity for online bookings.</h1>
        <p class="mt-3 text-sm text-stone-700">
          We're not accepting more booking requests via this form for the next 24 hours so the team
          can catch up. Please reach out directly:
        </p>
        <ul class="mt-3 space-y-1 text-sm">
          {contactPhone ? (
            <li>
              Call{' '}
              <a class="underline" href={`tel:${contactPhone}`}>
                {contactPhone}
              </a>
            </li>
          ) : null}
          {contactEmail ? (
            <li>
              Email{' '}
              <a class="underline" href={`mailto:${contactEmail}`}>
                {contactEmail}
              </a>
            </li>
          ) : null}
        </ul>
      </main>
    </body>
  </html>
);

// Imported by tests via this module to assert against the rendered
// page; not used at runtime.
export type { TenantPublicProfile };
