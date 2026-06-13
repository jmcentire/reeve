// Self-serve SaaS signup — the PUBLIC, unauthenticated entry to reeve.
//
// Server-rendered Hono JSX + HTMX + Tailwind CDN, NO SPA. A visitor lands
// on GET /saas/signup, fills in business name + owner email + archetype,
// and POSTs. The POST:
//   1. provisions a PENDING tenant via the provisioning service with a
//      SELF_SERVE LifecycleActor — never active. (The authority model
//      refuses activate/suspend/archive for self_serve, so this is the
//      only state a self-serve signup can produce.)
//   2. records the chosen archetype (vertical) on the tenant,
//   3. creates the OWNER operator (role 'owner', active),
//   4. mints an operator SESSION (the same mechanism magic-link uses) and
//      sets the session cookie, then
//   5. redirects to /saas/onboarding to configure the tenant.
//
// ACTIVATION IS GATED: this flow leaves the tenant PENDING. A self_serve
// actor cannot self-activate (the provisioning service refuses it); a
// platform admin activates from the super-admin console (or a future
// provisioning-ready + billing-active auto-gate). The onboarding surface
// shows "pending activation" throughout.
//
// Layer note (depcruise-legal): web/ may runtime-import domain/,
// persistence/ and jobs/. This file reaches the provisioning service in
// jobs/, persistence for the owner+session, and domain for the vertical
// catalog. It NEVER imports adapters/.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { TenantId } from '../../domain/types.js';
import { listVerticals } from '../../domain/vertical-catalog.js';
import {
  LifecycleAuthorityError,
  provisionTenant,
  selfServeActor,
} from '../../jobs/provisioning-service.js';
import { logger } from '../../observability/logger.js';
import { appendAuthEvent } from '../../persistence/auth-events.js';
import { createOperator, lookupOperatorByEmail } from '../../persistence/operators.js';
import { createSession } from '../../persistence/sessions.js';
import { setTenantVertical } from '../../persistence/tenant-vertical.js';
import { setSessionCookie } from '../auth/cookies.js';

export interface SaasSignupRoutesConfig {
  readonly secureCookies: boolean;
  readonly sessionMaxAgeMs: number;
  // The archetypes offered to self-serve signups. At v1 the surface is
  // deliberately NARROW: only solo professional services. Overridable for
  // tests / a future widening. Each id must exist in the vertical catalog.
  readonly offeredArchetypeIds?: readonly string[];
}

// v1: the single narrow archetype the self-serve surface offers.
const DEFAULT_OFFERED_ARCHETYPES: readonly string[] = ['solo_professional_services'];

export function saasSignupRoutes(config: SaasSignupRoutesConfig): Hono {
  const app = new Hono();

  const offeredIds =
    config.offeredArchetypeIds && config.offeredArchetypeIds.length > 0
      ? config.offeredArchetypeIds
      : DEFAULT_OFFERED_ARCHETYPES;

  function offeredArchetypes(): readonly { id: string; label: string }[] {
    return listVerticals()
      .filter((v) => offeredIds.includes(v.id))
      .map((v) => ({ id: v.id, label: v.label }));
  }

  // GET /saas/signup — the public signup form.
  app.get('/saas/signup', (c) => {
    return c.html(<SignupPage archetypes={offeredArchetypes()} />);
  });

  // POST /saas/signup — provision pending tenant + owner + session.
  app.post('/saas/signup', async (c) => {
    const form = await c.req.formData();
    const businessName = (form.get('business_name') ?? '').toString().trim();
    const email = (form.get('email') ?? '').toString().trim().toLowerCase();
    const ownerName = (form.get('owner_name') ?? '').toString().trim();
    const archetypeId = (form.get('archetype') ?? '').toString().trim();
    const timezone = (form.get('timezone') ?? '').toString().trim();

    const errors: string[] = [];
    if (!businessName) errors.push('Business name is required.');
    if (!isPlausibleEmail(email)) errors.push('Please enter a valid email address.');
    if (!ownerName) errors.push('Your name is required.');
    if (!archetypeId || !offeredIds.includes(archetypeId)) {
      errors.push('Please choose a valid business type.');
    }

    if (errors.length > 0) {
      return c.html(
        <SignupPage
          archetypes={offeredArchetypes()}
          errors={errors}
          values={{ businessName, email, ownerName, archetypeId }}
        />,
        400,
      );
    }

    // Duplicate-email / existing-tenant: if this email already belongs to
    // an operator, do NOT create a second tenant. Self-serve signup is for
    // NEW businesses; an existing operator should sign in instead. We tell
    // them plainly (they already chose to type their own email here, so
    // this is not an enumeration surface the way /login is).
    const existing = await lookupOperatorByEmail(email);
    if (existing) {
      return c.html(
        <SignupPage
          archetypes={offeredArchetypes()}
          errors={[
            'An account with that email already exists. Sign in instead — your existing business is waiting.',
          ]}
          values={{ businessName, ownerName, archetypeId }}
          showSignIn
        />,
        409,
      );
    }

    // 1. Provision a PENDING tenant via the self_serve authority path. The
    //    actor marker is server-derived from the email; provisionTenant
    //    authorizes the actor BEFORE any write and only ever mints pending.
    let tenantId: TenantId;
    try {
      const tenant = await provisionTenant({
        actor: selfServeActor(`signup:${email}`),
        name: businessName,
        ...(timezone ? { timezone } : {}),
      });
      tenantId = tenant.id;
    } catch (err) {
      if (err instanceof LifecycleAuthorityError) {
        // Should be unreachable (self_serve MAY create_tenant), but fail
        // closed with a clear message rather than a 500.
        logger.error({ err: err.message }, 'self-serve signup: provision authority denied');
        return c.html(
          <SignupPage
            archetypes={offeredArchetypes()}
            errors={['We could not start your account right now. Please try again shortly.']}
            values={{ businessName, email, ownerName, archetypeId }}
          />,
          403,
        );
      }
      throw err;
    }

    // 2. Record the chosen archetype on the tenant (validated against the
    //    catalog; falls back to general_services on an unknown id, but the
    //    form already constrains to offered ids).
    await setTenantVertical(tenantId, archetypeId);

    // 3. Create the OWNER operator (active so they can act immediately).
    const operator = await createOperator(tenantId, {
      email,
      displayName: ownerName,
      status: 'active',
      role: 'owner',
    });

    // 4. Mint a session and set the cookie (same mechanism as magic-link).
    const session = await createSession({
      operatorId: operator.id,
      tenantId: operator.tenantId,
      ipAddress: clientIp(c),
      userAgent: c.req.header('User-Agent') ?? null,
    });

    await appendAuthEvent({
      eventType: 'self_serve_signup_completed',
      actor: `operator:${operator.id}`,
      email,
      operatorId: operator.id,
      tenantId: operator.tenantId,
      ipAddress: clientIp(c),
      payload: { archetype: archetypeId, business_name: businessName },
    });

    setSessionCookie(c, session.token, {
      secure: config.secureCookies,
      maxAgeMs: config.sessionMaxAgeMs,
    });

    // 5. Land in onboarding. The tenant is PENDING; onboarding configures
    //    it but does NOT activate.
    return c.redirect('/saas/onboarding');
  });

  return app;
}

function clientIp(c: { req: { header: (n: string) => string | undefined } }): string | null {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    c.req.header('x-real-ip') ??
    null
  );
}

function isPlausibleEmail(s: string): boolean {
  if (!s || s.length > 320) return false;
  const at = s.indexOf('@');
  if (at <= 0 || at === s.length - 1) return false;
  if (s.indexOf('@', at + 1) !== -1) return false;
  return s.indexOf('.', at) > at;
}

interface SignupValues {
  readonly businessName?: string;
  readonly email?: string;
  readonly ownerName?: string;
  readonly archetypeId?: string;
}

const SignupPage: FC<{
  archetypes: readonly { id: string; label: string }[];
  errors?: readonly string[];
  values?: SignupValues;
  showSignIn?: boolean;
}> = ({ archetypes, errors = [], values = {}, showSignIn = false }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Start with Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto flex min-h-screen max-w-lg flex-col justify-center px-4 py-10">
        <h1 class="text-2xl font-semibold">Start your Reeve workspace</h1>
        <p class="mt-2 text-sm leading-relaxed text-stone-600">
          Reeve answers your phone, drafts replies, and queues every action for your approval until
          you trust it. Create your workspace below — we'll walk you through setup next. Your
          workspace stays <span class="font-medium">pending</span> until setup is finished and
          activated.
        </p>

        {errors.length > 0 ? (
          <ul class="mt-4 list-disc rounded-md border border-rose-200 bg-rose-50 px-5 py-3 text-sm text-rose-800">
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        ) : null}

        <form
          method="post"
          action="/saas/signup"
          class="mt-6 flex flex-col gap-4"
          autocomplete="on"
        >
          <label class="flex flex-col gap-1 text-sm font-medium text-stone-700">
            Business name
            <input
              class="rounded-md border border-stone-300 bg-white px-3 py-2 text-sm font-normal focus:border-stone-500 focus:outline-none"
              type="text"
              name="business_name"
              required
              value={values.businessName ?? ''}
              autocomplete="organization"
              placeholder="Jane Doe Coaching"
            />
          </label>

          <label class="flex flex-col gap-1 text-sm font-medium text-stone-700">
            Your email
            <input
              class="rounded-md border border-stone-300 bg-white px-3 py-2 text-sm font-normal focus:border-stone-500 focus:outline-none"
              type="email"
              name="email"
              required
              value={values.email ?? ''}
              autocomplete="email"
            />
          </label>

          <label class="flex flex-col gap-1 text-sm font-medium text-stone-700">
            Your name
            <input
              class="rounded-md border border-stone-300 bg-white px-3 py-2 text-sm font-normal focus:border-stone-500 focus:outline-none"
              type="text"
              name="owner_name"
              required
              value={values.ownerName ?? ''}
              autocomplete="name"
            />
          </label>

          <label class="flex flex-col gap-1 text-sm font-medium text-stone-700">
            What kind of business is this?
            <select
              class="rounded-md border border-stone-300 bg-white px-3 py-2 text-sm font-normal focus:border-stone-500 focus:outline-none"
              name="archetype"
              required
            >
              {archetypes.map((a) => (
                <option key={a.id} value={a.id} selected={values.archetypeId === a.id}>
                  {a.label}
                </option>
              ))}
            </select>
            <span class="text-xs font-normal text-stone-500">
              More business types open up after our solo-professional beta.
            </span>
          </label>

          <input type="hidden" name="timezone" value="" />

          <button
            type="submit"
            class="mt-2 rounded-md bg-stone-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-stone-800"
          >
            Create my workspace
          </button>
        </form>

        <p class="mt-6 text-sm text-stone-500">
          {showSignIn ? (
            <>
              Already have an account?{' '}
              <a class="font-medium text-stone-900 underline" href="/login">
                Sign in
              </a>
              .
            </>
          ) : (
            <>
              Already have an account?{' '}
              <a class="font-medium text-stone-900 underline" href="/login">
                Sign in
              </a>
              .
            </>
          )}
        </p>
      </main>
    </body>
  </html>
);
