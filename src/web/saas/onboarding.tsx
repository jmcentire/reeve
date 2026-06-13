// Self-serve SaaS onboarding — the AUTHENTICATED (owner) step flow that
// configures a freshly-signed-up PENDING tenant.
//
// This is a STEP flow (distinct from the conversational onboarder at
// /onboarding). The steps:
//
//   1. Commitment envelope — the operator's hard constraints, written
//      through the EXISTING tenant-policy mechanism so the hypervisor
//      actually enforces them on every agent action:
//        - fee floor      → pricing_min_amount  (rejects under-floor quotes)
//        - days off        → no_sundays          (rejects Sunday bookings)
//        - service area    → service_area         (descriptive; public-profile)
//      Completing step 1 drives the provisioning state machine forward
//      (unprovisioned → provisioning) via setProvisioningState, which a
//      self_serve actor IS authorized to do (drive its own provisioning).
//
//   2. Channel connect — STUBBED. Real Telnyx number / Gmail OAuth wiring
//      is the NEXT slice; this step is a clearly-marked placeholder.
//
//   3. Billing — wired to the PLATFORM Stripe subscription. POST
//      /saas/onboarding/billing creates the platform Stripe customer + a
//      subscription on the configured price (jobs/start-platform-subscription,
//      F-007 idempotent). The VERIFIED Stripe webhook (drain) then drives
//      billing_state — this step never sets billing_state itself (that is
//      platform/webhook authority; a self_serve actor cannot). When no
//      platform price is configured (dev/test), the step stays in its safe
//      stub and the tenant remains pending. TEST-MODE SAFE: a sk_test_* key +
//      test price creates a test-mode subscription with no live charge.
//
// ACTIVATION IS GATED THROUGHOUT: the tenant stays PENDING. The page shows
// a persistent "pending activation" banner. A self_serve actor CANNOT
// self-activate — only a platform admin (super-admin console) or a future
// provisioning-ready + billing-active auto-gate flips status to active.
//
// Layer note (depcruise-legal): web/ → domain/ + persistence/ + jobs/. This
// file reaches the provisioning service (jobs/) for the provisioning-state
// transition, persistence for the tenant + policy writes, and domain for the
// vertical catalog. It NEVER imports adapters/.

import { type Context, Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { Tenant } from '../../domain/types.js';
import { getVertical } from '../../domain/vertical-catalog.js';
import {
  LifecycleAuthorityError,
  selfServeActor,
  setProvisioningState,
} from '../../jobs/provisioning-service.js';
import { startPlatformSubscription } from '../../jobs/start-platform-subscription.js';
import { logger } from '../../observability/logger.js';
import { applyTenantPolicy, listTenantPolicies } from '../../persistence/tenant-policies.js';
import { getTenantById } from '../../persistence/tenants.js';
import { requireAuth } from '../auth/middleware.js';

export function saasOnboardingRoutes(): Hono {
  const app = new Hono();

  // GET /saas/onboarding — the step flow. Owner-only is enforced
  // structurally: a self-serve signup's session is the owner's, and an
  // already-active tenant is redirected to the operator dashboard.
  app.get('/saas/onboarding', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const tenant = await getTenantById(auth.tenantId);
    if (!tenant) return c.redirect('/login');
    // If the tenant is already active, onboarding is done as far as this
    // surface is concerned — send them to the real operator surface.
    if (tenant.status === 'active') return c.redirect('/operator/dashboard');

    const policies = await listTenantPolicies(auth.tenantId);
    const envelope = readEnvelope(policies);
    // Default step from tenant/envelope state; the stubbed steps 2/3 link
    // with ?step=N so the operator can read ahead. We never let the query
    // jump PAST step 1 until the envelope is configured.
    const defaultStep = currentStep(tenant, envelope.configured);
    const step = envelope.configured ? stepFromQuery(c, defaultStep) : 1;
    const subscribed = c.req.query('subscribed') === '1';
    return c.html(
      <OnboardingPage
        tenant={tenant}
        envelope={envelope}
        step={step}
        ownerName={auth.operator.displayName}
        subscribed={subscribed}
      />,
    );
  });

  // POST /saas/onboarding/envelope — step 1. Persists the commitment
  // envelope via the tenant-policy mechanism, then drives the provisioning
  // state machine forward.
  app.post('/saas/onboarding/envelope', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const tenant = await getTenantById(auth.tenantId);
    if (!tenant) return c.redirect('/login');
    if (tenant.status === 'active') return c.redirect('/operator/dashboard');

    const form = await c.req.formData();
    const feeFloorRaw = (form.get('fee_floor_dollars') ?? '').toString().trim();
    const serviceArea = (form.get('service_area') ?? '').toString().trim();
    const remoteAllowed = (form.get('remote_allowed') ?? '').toString() === 'on';
    const noSundays = (form.get('no_sundays') ?? '').toString() === 'on';

    const errors: string[] = [];
    const feeFloorDollars = Number(feeFloorRaw);
    if (!feeFloorRaw || !Number.isFinite(feeFloorDollars) || feeFloorDollars < 0) {
      errors.push('Enter a non-negative fee floor (e.g. 150).');
    }
    if (!serviceArea || serviceArea.length > 280) {
      errors.push('Describe your service area (up to 280 characters).');
    }

    if (errors.length > 0) {
      const policies = await listTenantPolicies(auth.tenantId);
      const envelope = readEnvelope(policies);
      return c.html(
        <OnboardingPage
          tenant={tenant}
          envelope={envelope}
          step={1}
          ownerName={auth.operator.displayName}
          errors={errors}
        />,
        400,
      );
    }

    // Persist the envelope as enforced tenant policies. These are the
    // operator's hard constraints — the hypervisor consults them on every
    // agent action (pricing_min_amount + no_sundays are live rules;
    // service_area is descriptive).
    const feeFloorCents = Math.round(feeFloorDollars * 100);
    await applyTenantPolicy(auth.tenantId, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: feeFloorCents },
      notes: 'self-serve onboarding: fee floor',
    });
    await applyTenantPolicy(auth.tenantId, {
      key: 'no_sundays',
      value: { enabled: noSundays },
      notes: 'self-serve onboarding: days off',
    });
    await applyTenantPolicy(auth.tenantId, {
      key: 'service_area',
      value: { enabled: true, description: serviceArea, remoteAllowed },
      notes: 'self-serve onboarding: service area',
    });

    // Drive the provisioning state machine forward. A self_serve actor MAY
    // set_provisioning_state on its OWN tenant (authorized in the service);
    // the actor + target are BOTH derived from the authenticated session
    // (kindex C-provisioning-authority: bound to exactly one pending tenant).
    // unprovisioned → provisioning is legal; re-running from provisioning is
    // an idempotent self-transition. It NEVER jumps to 'ready' — that's a
    // platform/service authority transition gated on server-side evidence.
    if (tenant.provisioningState === 'unprovisioned') {
      try {
        await setProvisioningState({
          // Server-bind the self_serve actor to exactly this session's tenant
          // (C-provisioning-authority): both the marker AND the bound tenantId
          // come from the authenticated session, never a client field.
          actor: selfServeActor(`onboarding:${auth.operator.id}`, auth.tenantId),
          tenantId: auth.tenantId,
          provisioningState: 'provisioning',
          reason: 'self-serve onboarding: commitment envelope configured',
        });
      } catch (err) {
        // Fail closed but legibly: an authority/transition error here is a
        // bug, not an operator mistake.
        logger.error(
          { err: err instanceof Error ? err.message : String(err), tenantId: auth.tenantId },
          'self-serve onboarding: provisioning-state transition failed',
        );
        if (err instanceof LifecycleAuthorityError) {
          return c.redirect('/saas/onboarding');
        }
        throw err;
      }
    }

    return c.redirect('/saas/onboarding?step=2');
  });

  // POST /saas/onboarding/billing — step 3. Creates the PLATFORM Stripe
  // customer + subscription (jobs/start-platform-subscription). It does NOT
  // set billing_state — the verified Stripe webhook drives that (platform
  // authority; a self_serve actor cannot set billing_state). TEST-MODE SAFE:
  // with a sk_test_* key + test price this creates a test-mode subscription
  // (no live charge). When no platform price is configured, it no-ops back to
  // the safe stub and the tenant stays pending.
  app.post('/saas/onboarding/billing', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const tenant = await getTenantById(auth.tenantId);
    if (!tenant) return c.redirect('/login');
    if (tenant.status === 'active') return c.redirect('/operator/dashboard');

    try {
      const result = await startPlatformSubscription({
        tenantId: auth.tenantId,
        ownerEmail: auth.operator.email,
        tenantName: tenant.name,
      });
      logger.info(
        { tenantId: auth.tenantId, kind: result.kind },
        'self-serve onboarding: platform subscription step',
      );
      if (result.kind === 'not_configured') {
        const policies = await listTenantPolicies(auth.tenantId);
        const envelope = readEnvelope(policies);
        return c.html(
          <OnboardingPage
            tenant={tenant}
            envelope={envelope}
            step={3}
            ownerName={auth.operator.displayName}
            billingStubReason={result.reason}
          />,
        );
      }
    } catch (err) {
      // Fail legibly: a Stripe/persistence error here is surfaced as a
      // billing-step error, not a silent pass. The tenant stays pending.
      logger.error(
        { err: err instanceof Error ? err.message : String(err), tenantId: auth.tenantId },
        'self-serve onboarding: platform subscription create failed',
      );
      const policies = await listTenantPolicies(auth.tenantId);
      const envelope = readEnvelope(policies);
      return c.html(
        <OnboardingPage
          tenant={tenant}
          envelope={envelope}
          step={3}
          ownerName={auth.operator.displayName}
          errors={['We could not start your subscription just now. Please try again.']}
        />,
        502,
      );
    }

    return c.redirect('/saas/onboarding?step=3&subscribed=1');
  });

  return app;
}

// ─── Commitment-envelope read model ───────────────────────────────────────

interface EnvelopeView {
  readonly configured: boolean;
  readonly feeFloorDollars: number | null;
  readonly serviceArea: string | null;
  readonly remoteAllowed: boolean;
  readonly noSundays: boolean;
}

function readEnvelope(
  policies: readonly { key: string; value: Readonly<Record<string, unknown>> }[],
): EnvelopeView {
  const byKey = new Map(policies.map((p) => [p.key, p.value]));
  const fee = byKey.get('pricing_min_amount');
  const area = byKey.get('service_area');
  const sundays = byKey.get('no_sundays');
  const feeCents = typeof fee?.amountCents === 'number' ? fee.amountCents : null;
  return {
    // The envelope is "configured" once the fee floor + service area
    // policies exist (step 1 writes all three together).
    configured: byKey.has('pricing_min_amount') && byKey.has('service_area'),
    feeFloorDollars: feeCents === null ? null : feeCents / 100,
    serviceArea: typeof area?.description === 'string' ? area.description : null,
    remoteAllowed: area?.remoteAllowed === true,
    noSundays: sundays?.enabled === true,
  };
}

// Which step to show. Step 1 (envelope) until it's configured; then the
// stubbed steps (2 channel-connect, 3 billing) which the operator can read
// but which don't change tenant state in this slice.
function currentStep(tenant: Tenant, envelopeConfigured: boolean): 1 | 2 | 3 {
  if (!envelopeConfigured) return 1;
  // After the envelope, provisioning is in flight; surface the stubbed
  // channel/billing steps so the operator understands what's coming.
  return tenant.provisioningState === 'unprovisioned' ? 1 : 2;
}

function stepFromQuery(c: Context, fallback: 1 | 2 | 3): 1 | 2 | 3 {
  const raw = c.req.query('step');
  if (raw === '2') return 2;
  if (raw === '3') return 3;
  if (raw === '1') return 1;
  return fallback;
}

// ─── Views ─────────────────────────────────────────────────────────────────

const OnboardingPage: FC<{
  tenant: Tenant;
  envelope: EnvelopeView;
  step: 1 | 2 | 3;
  ownerName: string;
  errors?: readonly string[];
  subscribed?: boolean;
  billingStubReason?: string | undefined;
}> = ({
  tenant,
  envelope,
  step,
  ownerName,
  errors = [],
  subscribed = false,
  billingStubReason,
}) => {
  const vertical = tenant.verticalId ? getVertical(tenant.verticalId) : undefined;
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Set up {tenant.name} · Reeve</title>
        <script src="https://cdn.tailwindcss.com" />
      </head>
      <body class="bg-stone-50 text-stone-900 antialiased">
        <main class="mx-auto flex min-h-screen max-w-2xl flex-col px-4 py-8">
          <header>
            <h1 class="text-2xl font-semibold">Set up {tenant.name}</h1>
            <p class="mt-1 text-sm text-stone-600">
              Welcome, {ownerName}. A few steps to get {vertical ? vertical.label : 'your business'}{' '}
              ready.
            </p>
          </header>

          <PendingBanner tenant={tenant} />

          <StepRail step={step} />

          {errors.length > 0 ? (
            <ul class="mt-4 list-disc rounded-md border border-rose-200 bg-rose-50 px-5 py-3 text-sm text-rose-800">
              {errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          ) : null}

          <section class="mt-6">
            {step === 1 ? <EnvelopeStep envelope={envelope} /> : null}
            {step === 2 ? <ChannelStep /> : null}
            {step === 3 ? (
              <BillingStep subscribed={subscribed} billingStubReason={billingStubReason} />
            ) : null}
          </section>
        </main>
      </body>
    </html>
  );
};

// The persistent "pending activation" banner. It is the truthful status of
// every self-serve tenant until a platform admin activates it.
const PendingBanner: FC<{ tenant: Tenant }> = ({ tenant }) => (
  <div class="mt-5 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
    <p class="font-medium">Pending activation</p>
    <p class="mt-1 leading-relaxed">
      Your workspace is set up but not yet live. Reeve won't send or receive anything on your behalf
      until your account is <span class="font-medium">activated</span> — that happens after setup is
      reviewed{tenant.provisioningState === 'provisioning' ? ' and your number is provisioned' : ''}
      . You can't activate your own workspace from here; we'll take it live for you.
    </p>
  </div>
);

const StepRail: FC<{ step: 1 | 2 | 3 }> = ({ step }) => {
  const labels: readonly [number, string][] = [
    [1, 'Your rules'],
    [2, 'Connect channels'],
    [3, 'Billing'],
  ];
  return (
    <ol class="mt-6 flex flex-wrap gap-2 text-xs">
      {labels.map(([n, label]) => {
        const done = step > n;
        const current = step === n;
        const tone = done
          ? 'bg-emerald-100 text-emerald-900 border-emerald-200'
          : current
            ? 'bg-stone-900 text-white border-stone-900'
            : 'bg-white text-stone-500 border-stone-200';
        return (
          <li key={label} class={`rounded-full border px-3 py-1 font-medium ${tone}`}>
            {n}. {label}
          </li>
        );
      })}
    </ol>
  );
};

// Step 1 — the real one. Writes enforced tenant policies.
const EnvelopeStep: FC<{ envelope: EnvelopeView }> = ({ envelope }) => (
  <article class="rounded-lg border border-stone-200 bg-white p-5">
    <h2 class="text-lg font-semibold">Your rules</h2>
    <p class="mt-1 text-sm text-stone-600">
      These are hard constraints. Reeve will never propose anything that breaks them — it queues for
      your approval instead.
    </p>
    <form method="post" action="/saas/onboarding/envelope" class="mt-4 flex flex-col gap-4">
      <label class="flex flex-col gap-1 text-sm font-medium text-stone-700">
        Minimum fee (your floor, in dollars)
        <input
          class="rounded-md border border-stone-300 bg-white px-3 py-2 text-sm font-normal focus:border-stone-500 focus:outline-none"
          type="number"
          name="fee_floor_dollars"
          min="0"
          step="1"
          required
          value={envelope.feeFloorDollars !== null ? String(envelope.feeFloorDollars) : ''}
          placeholder="150"
        />
        <span class="text-xs font-normal text-stone-500">
          Reeve rejects any quote below this. Enforced on every agent proposal.
        </span>
      </label>

      <label class="flex flex-col gap-1 text-sm font-medium text-stone-700">
        Service area
        <input
          class="rounded-md border border-stone-300 bg-white px-3 py-2 text-sm font-normal focus:border-stone-500 focus:outline-none"
          type="text"
          name="service_area"
          maxLength={280}
          required
          value={envelope.serviceArea ?? ''}
          placeholder="Greater Austin, TX — or remote"
        />
      </label>

      <label class="flex items-center gap-2 text-sm text-stone-700">
        <input type="checkbox" name="remote_allowed" checked={envelope.remoteAllowed} />I also take
        remote / virtual engagements
      </label>

      <label class="flex items-center gap-2 text-sm text-stone-700">
        <input type="checkbox" name="no_sundays" checked={envelope.noSundays} />
        Never book me on Sundays
      </label>

      <button
        type="submit"
        class="mt-2 self-start rounded-md bg-stone-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-stone-800"
      >
        Save my rules &amp; continue
      </button>
    </form>
  </article>
);

// Step 2 — STUB. Channel connect (number + inbox) is the next slice.
const ChannelStep: FC = () => (
  <article class="rounded-lg border border-stone-200 bg-white p-5">
    <h2 class="text-lg font-semibold">Connect your channels</h2>
    <span class="mt-2 inline-block rounded-full bg-sky-100 px-2.5 py-0.5 text-xs font-medium text-sky-800">
      Coming next
    </span>
    <p class="mt-3 text-sm leading-relaxed text-stone-600">
      Next, you'll connect a phone number and your inbox so Reeve can answer calls and draft
      replies. We're wiring this up now —{' '}
      <span class="font-medium">it isn't live in this build yet.</span> Your number is provisioned
      by our team as part of activation.
    </p>
    <div class="mt-4 flex gap-2">
      <span class="cursor-not-allowed rounded-md border border-stone-200 bg-stone-100 px-3 py-1.5 text-xs font-medium text-stone-400">
        Connect a number (soon)
      </span>
      <span class="cursor-not-allowed rounded-md border border-stone-200 bg-stone-100 px-3 py-1.5 text-xs font-medium text-stone-400">
        Connect Gmail (soon)
      </span>
    </div>
    <a
      href="/saas/onboarding?step=3"
      class="mt-5 inline-block rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
    >
      Continue to billing
    </a>
  </article>
);

// Step 3 — Billing. Creates the PLATFORM Stripe subscription (the verified
// Stripe webhook then drives billing_state — a self_serve actor cannot set
// billing_state itself; that is platform/webhook authority). When the platform
// price is not configured, startPlatformSubscription no-ops and this step
// stays a safe explanatory stub.
const BillingStep: FC<{ subscribed: boolean; billingStubReason?: string | undefined }> = ({
  subscribed,
  billingStubReason,
}) => (
  <article class="rounded-lg border border-stone-200 bg-white p-5">
    <h2 class="text-lg font-semibold">Billing</h2>
    {billingStubReason ? (
      <div class="mt-3 rounded-md border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
        <p class="font-medium">Billing is not configured in this environment.</p>
        <p class="mt-1 leading-relaxed">
          Reeve did not start a subscription because {billingStubReason}. Your workspace stays{' '}
          <span class="font-medium">pending</span> until billing is configured and activation is
          reviewed.
        </p>
      </div>
    ) : null}
    {subscribed ? (
      <div class="mt-3 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
        <p class="font-medium">Your subscription is starting.</p>
        <p class="mt-1 leading-relaxed">
          We've started your subscription. Your billing status updates automatically once payment is
          confirmed. Your workspace stays <span class="font-medium">pending</span> until we activate
          it for you — you'll get an email when it's live.
        </p>
      </div>
    ) : (
      <>
        <p class="mt-3 text-sm leading-relaxed text-stone-600">
          Start your Reeve subscription. If a trial is configured, you won't be charged until it
          ends — and your workspace stays <span class="font-medium">pending</span> until we activate
          it for you.
        </p>
        <form method="post" action="/saas/onboarding/billing" class="mt-4">
          <button
            type="submit"
            class="rounded-md bg-stone-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-stone-800"
          >
            Start my subscription
          </button>
        </form>
        <p class="mt-3 text-xs leading-relaxed text-stone-500">
          You can also finish setup now and add billing later; Reeve won't send or receive anything
          until your workspace is activated.
        </p>
      </>
    )}
  </article>
);
