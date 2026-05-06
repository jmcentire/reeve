// Operator integrations management page. v0 surfaces the Housecall
// Pro Connect flow (API-key path) — owner-only. Per the FSM ADR,
// HCP's documented surface is MAX-plan API-key access; OAuth is
// gated on partner-account verification.
//
// Routes:
//   GET  /operator/integrations              — landing list of available integrations
//   GET  /operator/integrations/housecallpro — Connect form (API-key) or status
//   POST /operator/integrations/housecallpro — submit API key, store in Signet, mark connected
//   POST /operator/integrations/housecallpro/disconnect — soft disconnect

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { OperatorRole } from '../../domain/types.js';
import { disconnectFsm, getFsmConnection, upsertFsmConnection } from '../../persistence/fsm.js';
import type { SignetClient } from '../../signet/interface.js';
import { requireRole } from '../auth/middleware.js';

export interface IntegrationsRoutesOptions {
  readonly signet: SignetClient;
}

export function integrationsRoutes(opts: IntegrationsRoutesOptions): Hono {
  const app = new Hono();

  app.get('/operator/integrations', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const fsm = await getFsmConnection(auth.tenantId);
    return c.html(
      <IntegrationsLanding role={auth.operator.role} fsmActive={fsm?.fsmProvider ?? null} />,
    );
  });

  app.get('/operator/integrations/housecallpro', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const fsm = await getFsmConnection(auth.tenantId);
    const connected =
      fsm?.fsmProvider === 'housecallpro'
        ? { hint: fsm.webhookSecretHint, since: fsm.connectedAt }
        : null;
    return c.html(<HousecallProConnect connected={connected} />);
  });

  app.post('/operator/integrations/housecallpro', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const apiKey = String(form.get('api_key') ?? '').trim();
    if (apiKey.length < 8) {
      return c.html(
        <HousecallProConnect
          connected={null}
          error="API key looks too short. Paste the full MAX-plan API key from Housecall Pro."
        />,
        400,
      );
    }
    const webhookSecret = String(form.get('webhook_secret') ?? '').trim();

    await opts.signet.put({
      tenantId: auth.tenantId,
      vendor: 'housecallpro',
      credentialKey: 'api_key',
      value: apiKey,
    });
    if (webhookSecret) {
      await opts.signet.put({
        tenantId: auth.tenantId,
        vendor: 'housecallpro',
        credentialKey: 'webhook_secret',
        value: webhookSecret,
      });
    }
    await upsertFsmConnection(auth.tenantId, {
      fsmProvider: 'housecallpro',
      authMode: 'api_key',
      ...(webhookSecret ? { webhookSecretHint: webhookSecret.slice(-8) } : {}),
      connectedBy: auth.operator.id,
    });
    return c.redirect('/operator/integrations/housecallpro?connected=1', 303);
  });

  app.post('/operator/integrations/housecallpro/disconnect', async (c) => {
    const auth = requireRole(c, ['owner']);
    if (auth instanceof Response) return auth;
    await disconnectFsm(auth.tenantId);
    await opts.signet.delete(auth.tenantId, 'housecallpro', 'api_key').catch(() => {});
    await opts.signet.delete(auth.tenantId, 'housecallpro', 'webhook_secret').catch(() => {});
    return c.redirect('/operator/integrations', 303);
  });

  return app;
}

const IntegrationsLanding: FC<{
  readonly role: OperatorRole;
  readonly fsmActive: string | null;
}> = (props) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Integrations — Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-3xl p-8">
        <h1 class="text-2xl font-semibold mb-6">Integrations</h1>
        <p class="text-stone-600 mb-6">
          Connect Reeve to the tools your business already runs on. Each integration is
          tenant-scoped — only your data passes through.
        </p>

        <section class="space-y-4">
          <Card
            title="Housecall Pro"
            href="/operator/integrations/housecallpro"
            status={props.fsmActive === 'housecallpro' ? 'connected' : 'not-connected'}
            description="Sync customer-facing bookings to HCP jobs. Reeve drafts and books; HCP dispatches and bills."
          />
          <Card
            title="Jobber"
            href="#"
            status="coming-soon"
            description="GraphQL adapter scaffolded; full implementation lands when a Jobber-using tenant connects."
          />
        </section>

        <p class="mt-8 text-sm text-stone-500">
          <a href="/operator/dashboard" class="underline">
            Back to dashboard
          </a>
        </p>
      </main>
    </body>
  </html>
);

const Card: FC<{
  readonly title: string;
  readonly href: string;
  readonly status: 'connected' | 'not-connected' | 'coming-soon';
  readonly description: string;
}> = ({ title, href, status, description }) => {
  const badge =
    status === 'connected'
      ? { label: 'Connected', cls: 'bg-emerald-100 text-emerald-800' }
      : status === 'coming-soon'
        ? { label: 'Coming soon', cls: 'bg-stone-100 text-stone-600' }
        : { label: 'Not connected', cls: 'bg-stone-100 text-stone-700' };
  const content = (
    <div class="rounded border border-stone-200 bg-white p-4 hover:border-stone-400 transition">
      <div class="flex items-baseline justify-between">
        <h2 class="text-lg font-medium">{title}</h2>
        <span class={`text-xs px-2 py-0.5 rounded ${badge.cls}`}>{badge.label}</span>
      </div>
      <p class="text-sm text-stone-600 mt-2">{description}</p>
    </div>
  );
  if (status === 'coming-soon') return content;
  return (
    <a href={href} class="block">
      {content}
    </a>
  );
};

const HousecallProConnect: FC<{
  readonly connected: { readonly hint: string | null; readonly since: Date } | null;
  readonly error?: string;
}> = ({ connected, error }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Housecall Pro — Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-2xl p-8">
        <h1 class="text-2xl font-semibold mb-2">Housecall Pro</h1>
        <p class="text-stone-600 mb-6">
          Connect Reeve to your Housecall Pro account. Reeve uses your API key to create jobs when
          you book customers, and listens for HCP webhooks so you can ask Reeve about job status
          without leaving the conversation.
        </p>

        {connected ? (
          <div class="rounded border border-emerald-300 bg-emerald-50 p-4 mb-6">
            <p class="font-medium text-emerald-900">Connected.</p>
            <p class="text-sm text-emerald-800 mt-1">
              Connected since {connected.since.toLocaleString()}.{' '}
              {connected.hint
                ? `Webhook secret ends in …${connected.hint}.`
                : 'No webhook secret configured.'}
            </p>
            <form
              method="post"
              action="/operator/integrations/housecallpro/disconnect"
              class="mt-3"
            >
              <button type="submit" class="text-sm text-red-700 hover:text-red-900 underline">
                Disconnect
              </button>
            </form>
          </div>
        ) : null}

        <form method="post" action="/operator/integrations/housecallpro" class="space-y-4">
          {error ? (
            <div class="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-800">
              {error}
            </div>
          ) : null}
          <label class="block">
            <span class="text-sm font-medium text-stone-700">Housecall Pro API key</span>
            <input
              type="password"
              name="api_key"
              required
              autocomplete="off"
              class="mt-1 w-full rounded border border-stone-300 px-3 py-2 font-mono text-sm"
              placeholder="paste your MAX-plan API key"
            />
            <span class="text-xs text-stone-500 mt-1 block">
              Find this under Settings → API in your HCP dashboard. Stored encrypted at rest.
            </span>
          </label>

          <label class="block">
            <span class="text-sm font-medium text-stone-700">
              Webhook signing secret (optional)
            </span>
            <input
              type="password"
              name="webhook_secret"
              autocomplete="off"
              class="mt-1 w-full rounded border border-stone-300 px-3 py-2 font-mono text-sm"
              placeholder="HMAC-SHA256 secret for verifying incoming webhooks"
            />
            <span class="text-xs text-stone-500 mt-1 block">
              Configure HCP to POST events to{' '}
              <code class="bg-stone-100 px-1">/webhooks/housecallpro</code> and paste the signing
              secret here. Without this, Reeve won't accept webhook deliveries.
            </span>
          </label>

          <div class="flex gap-2">
            <button
              type="submit"
              class="bg-stone-900 text-white px-4 py-2 rounded text-sm font-medium hover:bg-stone-800"
            >
              {connected ? 'Update credentials' : 'Connect'}
            </button>
            <a
              href="/operator/integrations"
              class="bg-white border border-stone-300 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
            >
              Cancel
            </a>
          </div>
        </form>
      </main>
    </body>
  </html>
);
