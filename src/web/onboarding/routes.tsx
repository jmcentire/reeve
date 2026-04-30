// Onboarding chat UI. Server-rendered Hono JSX with Tailwind CDN + HTMX.
// Mirrors the operator chat surface (src/web/operator/chat.tsx) but
// runs the onboarder agent instead, which mutates onboarding state
// directly rather than queuing actions for review.
//
// Auth: requires a session — for v0.5 the operator is created out of
// band by the founder via ops/scripts/provision-tenant.ts, then the
// magic-link delivers them here. Public-signup (visitor → email →
// magic link → tenant created) is a later slice.
//
// When onboarding is complete (state.completedAt set), the route
// redirects to /operator/chat — the regular operator surface.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { type PhoneProvisioner, runOnboarderTurn } from '../../agents/onboarder.js';
import type { AgentTransport } from '../../agents/runtime.js';
import type { TenantOnboardingState } from '../../domain/types.js';
import type { PricingBootstrapEnqueue } from '../../jobs/pricing-bootstrap-from-onboarding.js';
import { logger } from '../../observability/logger.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../../persistence/operator-chat.js';
import { ensureOnboardingState, getOnboardingState } from '../../persistence/tenant-onboarding.js';
import { requireAuth } from '../auth/middleware.js';
import { ViewRenderer } from '../operator/views.js';

export interface OnboardingRoutesConfig {
  readonly transport: AgentTransport;
  // Optional production phone-provisioner. When unset, step 5 records
  // the operator's preference and the founder runs the CLI manually
  // (v0.5 concierge). Production buildApp wires
  // RestTelnyxProvisioningClient + provisionTenantNumber here.
  readonly phoneProvisioner?: PhoneProvisioner;
  // Optional pg-boss-backed enqueue for the step-3 pricing-bootstrap
  // trigger. When set, the onboarder writes a queue row instead of
  // running the scrape inline; the scheduler process picks it up.
  // When unset (dev / local), step 3 still fires inline.
  readonly pricingBootstrapEnqueue?: PricingBootstrapEnqueue;
}

export function onboardingRoutes(config: OnboardingRoutesConfig): Hono {
  const app = new Hono();

  app.get('/onboarding', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const state = await ensureOnboardingState(auth.tenantId);
    if (state.completedAt) {
      return c.redirect('/operator/chat');
    }
    const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
      direction: 'asc',
      limit: 50,
    });
    return c.html(
      <OnboardingPage operatorName={auth.operator.displayName} state={state} turns={turns} />,
    );
  });

  // HTMX endpoint: append operator turn → run onboarder → append agent
  // turn, return the thread + step indicator for swap-in.
  app.post('/onboarding/turn', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;

    const existing = await getOnboardingState(auth.tenantId);
    if (existing?.completedAt) {
      // The operator should have been redirected by GET /onboarding;
      // a stale form post lands here. Bounce them to operator chat.
      return c.html(
        <ErrorFragment message="Onboarding complete. Reloading…" redirectTo="/operator/chat" />,
      );
    }

    const form = await c.req.formData();
    const message = (form.get('message') ?? '').toString().trim();
    if (!message) {
      const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
        direction: 'asc',
        limit: 50,
      });
      const state = existing ?? (await ensureOnboardingState(auth.tenantId));
      return c.html(<OnboardingShell state={state} turns={turns} />);
    }

    try {
      await runOnboarderTurn({
        transport: config.transport,
        tenantId: auth.tenantId,
        operatorId: auth.operator.id,
        operatorMessage: message,
        ...(config.phoneProvisioner ? { phoneProvisioner: config.phoneProvisioner } : {}),
        ...(config.pricingBootstrapEnqueue
          ? { pricingBootstrapEnqueue: config.pricingBootstrapEnqueue }
          : {}),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error({ err: reason, tenantId: auth.tenantId }, 'onboarder turn failed');
      await appendChatTurn(auth.tenantId, {
        operatorId: auth.operator.id,
        role: 'system',
        content: `Something went wrong handling that: ${reason}`,
      });
    }

    const after = await ensureOnboardingState(auth.tenantId);
    const turns = await listChatTurns(auth.tenantId, auth.operator.id, {
      direction: 'asc',
      limit: 50,
    });
    return c.html(<OnboardingShell state={after} turns={turns} />);
  });

  return app;
}

const OnboardingPage: FC<{
  operatorName: string;
  state: TenantOnboardingState;
  turns: readonly ChatTurn[];
}> = ({ operatorName, state, turns }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Welcome to Reeve · Onboarding</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@2.0.3" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-6">
        <header>
          <h1 class="text-2xl font-semibold">
            {turns.length === 0 ? 'Welcome to Reeve' : 'Welcome back'}
          </h1>
          <p class="mt-1 text-sm text-stone-600">
            {turns.length === 0
              ? `Setup chat for ${operatorName}. About 20 minutes start to finish.`
              : `Picking up where you left off — step ${state.currentStep} of 8.`}
          </p>
        </header>

        <section id="onboarding-shell" class="mt-6 flex-1">
          <OnboardingShell state={state} turns={turns} />
        </section>

        <form
          class="mt-4 flex items-end gap-2"
          hx-post="/onboarding/turn"
          hx-target="#onboarding-shell"
          hx-swap="innerHTML"
          hx-on--after-request="this.querySelector('textarea').value = ''"
        >
          <textarea
            class="min-h-[3rem] flex-1 resize-y rounded-md border border-stone-300 bg-white p-2 text-sm focus:border-stone-500 focus:outline-none"
            name="message"
            placeholder="Type your reply…"
            required
          />
          <button
            type="submit"
            class="rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
          >
            Send
          </button>
        </form>
      </main>
    </body>
  </html>
);

// HTMX swap target: step indicator + thread together. The form posts
// keep the indicator and the conversation in sync.
const OnboardingShell: FC<{ state: TenantOnboardingState; turns: readonly ChatTurn[] }> = ({
  state,
  turns,
}) => (
  <>
    <StepIndicator state={state} />
    <ConnectPanel step={state.currentStep} completedSteps={state.completedSteps} />
    <div class="mt-4">
      <OnboardingThread turns={turns} />
    </div>
  </>
);

// Per-step connect-action panel. Steps 4, 6, 7 launch external OAuth
// flows; the panel renders whichever links are relevant to the current
// step. Hidden once the step has completed (in completedSteps) so a
// returning operator doesn't see stale "Connect" buttons. The hrefs
// point at existing OAuth routes — they redirect to /onboarding on
// completion (browser navigation, not HTMX).
const ConnectPanel: FC<{
  step: TenantOnboardingState['currentStep'];
  completedSteps: TenantOnboardingState['completedSteps'];
}> = ({ step, completedSteps }) => {
  if (completedSteps.includes(step)) return null;
  if (step === 4) {
    return (
      <ConnectCard
        title="Step 4 — connect Gmail + Calendar"
        body="Reeve needs read access to draft replies and see your day. You can revoke any time."
        href="/oauth/connect/google"
        ctaLabel="Connect Gmail + Calendar"
      />
    );
  }
  if (step === 6) {
    return (
      <ConnectCard
        title="Step 6 — link Stripe Connect"
        body="Stripe stays in your control — Reeve drafts invoices, you take the money. KYC may take 1–3 days."
        href="/stripe/connect/start"
        ctaLabel="Connect Stripe"
      />
    );
  }
  if (step === 7) {
    return (
      <ConnectCard
        title="Step 7 — QuickBooks (optional)"
        body="Optional — connect QBO so Reeve has invoice history when those customers reach out. Skip if you don't use QuickBooks."
        href="/oauth/connect/intuit"
        ctaLabel="Connect QuickBooks"
      />
    );
  }
  return null;
};

const ConnectCard: FC<{
  title: string;
  body: string;
  href: string;
  ctaLabel: string;
}> = ({ title, body, href, ctaLabel }) => (
  <article class="mt-3 rounded-md border border-sky-200 bg-sky-50 p-3 text-sm">
    <h3 class="font-medium text-sky-900">{title}</h3>
    <p class="mt-1 text-sky-800">{body}</p>
    <a
      href={href}
      class="mt-2 inline-block rounded-md bg-sky-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-800"
    >
      {ctaLabel}
    </a>
  </article>
);

const StepIndicator: FC<{ state: TenantOnboardingState }> = ({ state }) => {
  const labels = [
    'business name',
    'services',
    'web presence',
    'inbox + calendar',
    'phone number',
    'stripe',
    'quickbooks',
    'rehearsal',
  ];
  const completed = new Set(state.completedSteps);
  return (
    <ol class="flex flex-wrap items-center gap-1 text-xs">
      {labels.map((label, idx) => {
        const step = idx + 1;
        const done = completed.has(step as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8);
        const current = state.currentStep === step && !state.completedAt;
        const tone = done
          ? 'bg-emerald-100 text-emerald-900 border-emerald-200'
          : current
            ? 'bg-stone-900 text-white border-stone-900'
            : 'bg-white text-stone-500 border-stone-200';
        return (
          <li key={label} class={`rounded-full border px-2 py-0.5 font-medium ${tone}`}>
            {step}. {label}
          </li>
        );
      })}
    </ol>
  );
};

const OnboardingThread: FC<{ turns: readonly ChatTurn[] }> = ({ turns }) => (
  <ul class="flex flex-col gap-3">
    {turns.length === 0 ? (
      <li class="rounded-md border border-dashed border-stone-300 bg-white p-4 text-sm text-stone-500">
        Reeve hasn't said anything yet. Type "hi" or your business name to begin.
      </li>
    ) : null}
    {turns.map((t) => (
      <li key={t.id}>
        <ChatBubble turn={t} />
      </li>
    ))}
  </ul>
);

const ChatBubble: FC<{ turn: ChatTurn }> = ({ turn }) => {
  if (turn.role === 'operator') {
    return (
      <div class="flex justify-end">
        <div class="max-w-[75%] rounded-2xl bg-stone-900 px-4 py-2 text-sm text-white">
          <pre class="whitespace-pre-wrap font-sans">{turn.content}</pre>
        </div>
      </div>
    );
  }
  if (turn.role === 'agent') {
    const view = (turn.payload as { view?: unknown }).view;
    return (
      <div class="flex justify-start">
        <div class="max-w-[80%]">
          <div class="rounded-2xl bg-white px-4 py-2 text-sm text-stone-900 shadow-sm">
            <pre class="whitespace-pre-wrap font-sans">{turn.content}</pre>
          </div>
          {view ? <ViewRenderer view={view} /> : null}
        </div>
      </div>
    );
  }
  return (
    <div class="flex justify-center">
      <div class="rounded-md bg-amber-50 px-3 py-1 text-xs text-amber-900">{turn.content}</div>
    </div>
  );
};

const ErrorFragment: FC<{ message: string; redirectTo?: string }> = ({ message, redirectTo }) => (
  <div class="rounded-md border border-rose-300 bg-rose-50 p-3 text-sm text-rose-800">
    {message}
    {redirectTo ? (
      <script
        // biome-ignore lint/security/noDangerouslySetInnerHtml: trusted server-rendered url
        dangerouslySetInnerHTML={{
          __html: `setTimeout(() => location.assign('${redirectTo}'), 500);`,
        }}
      />
    ) : null}
  </div>
);
