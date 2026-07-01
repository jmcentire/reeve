// Super-admin (platform-admin) console — the SaaS platform surface.
//
// Server-rendered Hono JSX + HTMX + Tailwind CDN, NO SPA, matching the
// operator review-queue pattern. Every route is behind the FAIL-CLOSED
// platform-admin gate (requirePlatformAdmin). The founder lists the tenant
// estate, provisions new tenants, and drives lifecycle transitions
// (suspend / resume / archive / set billing) — each via HTMX, swapping the
// affected tenant row in place.
//
// ALL mutations call the provisioning service (jobs/provisioning-service.ts)
// with a platform_admin LifecycleActor DERIVED FROM THE AUTHENTICATED
// SESSION — never from client input. The service authorizes + audits the
// operation; this UI never substitutes for that authority check.
//
// Layer note (depcruise-legal): web/ may runtime-import domain/, persistence/
// and jobs/. The console reaches the provisioning service in jobs/ and the
// privileged tenant lister in persistence/. It NEVER imports adapters/.

import { type Context, Hono } from 'hono';
import type { FC } from 'hono/jsx';
import {
  BILLING_STATES,
  type ExternalAuthorityDenialReason,
  IllegalLifecycleTransitionError,
  type LifecycleActor,
  effectiveExternalAuthority,
} from '../../domain/tenant-lifecycle.js';
import type { BillingState, Tenant, TenantId, TenantStatus } from '../../domain/types.js';
import { tenantId as toTenantId } from '../../domain/types.js';
import {
  LifecycleAuthorityError,
  archiveTenant,
  effectiveExternalAuthorityForTenant,
  provisionTenant,
  resumeTenant,
  setBillingState,
  suspendTenant,
} from '../../jobs/provisioning-service.js';
import { listEvents } from '../../persistence/events.js';
import { TenantNotFoundError } from '../../persistence/tenant-lifecycle.js';
import { getTenantById, listAllTenants } from '../../persistence/tenants.js';
import { platformAdminActor, requirePlatformAdmin } from './platform-admin.js';

// A tenant plus its computed external-authority decision. The list renders
// one row per tenant; the row shows the four lifecycle dimensions and
// whether the tenant is currently allowed to take external actions.
interface TenantView {
  readonly tenant: Tenant;
  readonly allowed: boolean;
  readonly authorityDetail: string;
  readonly authorityReason?: ExternalAuthorityDenialReason | undefined;
}

// Lifecycle-transition audit event types, surfaced on the detail page.
const LIFECYCLE_EVENT_TYPES: readonly string[] = [
  'tenant_status_changed',
  'tenant_provisioning_state_changed',
  'tenant_billing_state_changed',
  'tenant_security_state_changed',
];

export function adminConsoleRoutes(): Hono {
  const app = new Hono();

  // GET /admin — the tenant estate. One row per tenant: status + the three
  // SaaS state machines + effective external authority (allowed/blocked).
  app.get('/admin', async (c) => {
    const admin = await requirePlatformAdmin(c);
    if (admin instanceof Response) return admin;
    const tenants = await listAllTenants();
    const views = tenants.map((t) => toView(t));
    return c.html(<ConsolePage views={views} adminEmail={admin.operator.email} />);
  });

  // GET /admin/tenants/:id — detail: lifecycle states, effective external
  // authority (+ denial reason if blocked), and recent lifecycle audit
  // events. effectiveExternalAuthorityForTenant reads the live system mode,
  // so the detail page reflects the per-system F-008 gate too.
  app.get('/admin/tenants/:id', async (c) => {
    const admin = await requirePlatformAdmin(c);
    if (admin instanceof Response) return admin;
    const id = toTenantId(c.req.param('id'));
    const tenant = await getTenantById(id);
    if (!tenant) return c.html(<NotFoundPage />, 404);
    const authority = await effectiveExternalAuthorityForTenant(id);
    const events = await listEvents(id, { limit: 50 });
    const lifecycleEvents = events.filter((e) => LIFECYCLE_EVENT_TYPES.includes(e.eventType));
    return c.html(
      <TenantDetailPage
        tenant={tenant}
        authority={authority}
        events={lifecycleEvents}
        adminEmail={admin.operator.email}
      />,
    );
  });

  // POST /admin/tenants — provision a new (pending, unprovisioned) tenant.
  // The provisioning service mints it; even a platform admin only creates a
  // pending tenant (activation is a separate gated transition). On success
  // we re-render the full list (HTMX swaps the table body) so the new row
  // appears at the top.
  app.post('/admin/tenants', async (c) => {
    const admin = await requirePlatformAdmin(c);
    if (admin instanceof Response) return admin;
    const form = await c.req.formData();
    const name = readString(form.get('name'));
    if (!name) {
      return c.html(<ErrorBanner message="Tenant name is required." />, 400);
    }
    const timezone = readString(form.get('timezone'));
    try {
      await provisionTenant({
        actor: platformAdminActor(admin),
        name,
        ...(timezone ? { timezone } : {}),
      });
    } catch (err) {
      return c.html(<ErrorBanner message={errorMessage(err)} />, mapErrorStatus(err));
    }
    const tenants = await listAllTenants();
    return c.html(<TenantTableBody views={tenants.map(toView)} />);
  });

  // POST /admin/tenants/:id/suspend|resume|archive — drive a status
  // transition via the provisioning service, then swap the affected row.
  app.post('/admin/tenants/:id/suspend', (c) =>
    handleLifecycleMutation(c, (actor, id, reason) =>
      suspendTenant({ actor, tenantId: id, ...(reason ? { reason } : {}) }),
    ),
  );

  app.post('/admin/tenants/:id/resume', (c) =>
    handleLifecycleMutation(c, (actor, id, reason) =>
      resumeTenant({ actor, tenantId: id, ...(reason ? { reason } : {}) }),
    ),
  );

  app.post('/admin/tenants/:id/archive', (c) =>
    handleLifecycleMutation(c, (actor, id, reason) =>
      archiveTenant({ actor, tenantId: id, ...(reason ? { reason } : {}) }),
    ),
  );

  // POST /admin/tenants/:id/billing — set the billing state (STUB driver;
  // the real Stripe webhook slice will drive this on a webhook). billing_state
  // comes from the row's <select>; validated against BILLING_STATES.
  app.post('/admin/tenants/:id/billing', async (c) => {
    const admin = await requirePlatformAdmin(c);
    if (admin instanceof Response) return admin;
    const id = toTenantId(c.req.param('id'));
    const form = await c.req.formData();
    const raw = readString(form.get('billing_state'));
    if (!raw || !(BILLING_STATES as readonly string[]).includes(raw)) {
      return c.html(<ErrorBanner message="Invalid billing state." />, 400);
    }
    try {
      await setBillingState({
        actor: platformAdminActor(admin),
        tenantId: id,
        billingState: raw as BillingState,
      });
    } catch (err) {
      return c.html(<ErrorBanner message={errorMessage(err)} />, mapErrorStatus(err));
    }
    const tenant = await getTenantById(id);
    if (!tenant) return c.html(<NotFoundFragment />, 404);
    return c.html(<TenantRow view={toView(tenant)} />);
  });

  return app;
}

// Shared handler for suspend/resume/archive: gate, derive actor, run the
// transition via the service, re-fetch + swap the row. A 409 distinguishes
// an illegal lifecycle transition (e.g. resume an archived tenant) from a
// 403 authority denial.
async function handleLifecycleMutation(
  c: Context,
  op: (actor: LifecycleActor, id: TenantId, reason: string | undefined) => Promise<unknown>,
): Promise<Response> {
  const admin = await requirePlatformAdmin(c);
  if (admin instanceof Response) return admin;
  const rawId = c.req.param('id');
  if (!rawId) return c.html(<NotFoundFragment />, 404);
  const id = toTenantId(rawId);
  const form = await c.req.formData();
  const reason = readString(form.get('reason'));
  try {
    await op(platformAdminActor(admin), id, reason);
  } catch (err) {
    return c.html(<ErrorBanner message={errorMessage(err)} />, mapErrorStatus(err));
  }
  const tenant = await getTenantById(id);
  if (!tenant) return c.html(<NotFoundFragment />, 404);
  return c.html(<TenantRow view={toView(tenant)} />);
}

// Compute the external-authority decision purely from the tenant snapshot,
// treating the per-system gate as nominal. The LIST uses this (cheap, no
// system-mode read per row); the DETAIL page uses the I/O-aware
// effectiveExternalAuthorityForTenant which also folds in the live system
// mode. The list's intent is "is this tenant intrinsically configured to
// ship", so showing the tenant-dimension result is the right altitude.
function toView(tenant: Tenant): TenantView {
  const decision = effectiveExternalAuthority({
    tenant: {
      status: tenant.status,
      provisioningState: tenant.provisioningState,
      billingState: tenant.billingState,
      securityState: tenant.securityState,
    },
    system: { externalMutationAllowed: true, mode: 'safe', stale: false },
  });
  return {
    tenant,
    allowed: decision.allowed,
    authorityDetail: decision.detail,
    authorityReason: decision.reason,
  };
}

// ─── Pages ─────────────────────────────────────────────────────────────

const ConsolePage: FC<{ views: readonly TenantView[]; adminEmail: string }> = ({
  views,
  adminEmail,
}) => (
  <Shell title="Tenants · Reeve admin">
    <header class="flex items-baseline justify-between">
      <h1 class="text-2xl font-semibold">Platform admin · Tenants</h1>
      <span class="text-sm text-stone-500">Signed in as {adminEmail} · platform admin</span>
    </header>
    <p class="mt-1 text-sm text-stone-600">
      {views.length === 0
        ? 'No tenants yet. Provision the first one below.'
        : `${views.length} tenant${views.length === 1 ? '' : 's'} across the platform.`}
    </p>

    <ProvisionForm />

    <div class="mt-6 overflow-x-auto rounded-lg border border-stone-200 bg-white shadow-sm">
      <table class="min-w-full divide-y divide-stone-200 text-sm">
        <thead class="bg-stone-100 text-left text-xs uppercase tracking-wide text-stone-500">
          <tr>
            <th class="px-4 py-2">Tenant</th>
            <th class="px-4 py-2">Status</th>
            <th class="px-4 py-2">Provisioning</th>
            <th class="px-4 py-2">Billing</th>
            <th class="px-4 py-2">Security</th>
            <th class="px-4 py-2">External authority</th>
            <th class="px-4 py-2">Actions</th>
          </tr>
        </thead>
        <TenantTableBody views={views} />
      </table>
    </div>
  </Shell>
);

// The <tbody> is its own component so a provision POST can swap the whole
// table body (new row at top) while a per-row mutation swaps just one <tr>.
const TenantTableBody: FC<{ views: readonly TenantView[] }> = ({ views }) => (
  <tbody id="tenant-rows" class="divide-y divide-stone-100">
    {views.length === 0 ? (
      <tr>
        <td class="px-4 py-6 text-center text-stone-500" colSpan={7}>
          No tenants yet.
        </td>
      </tr>
    ) : (
      views.map((v) => <TenantRow key={v.tenant.id} view={v} />)
    )}
  </tbody>
);

const TenantRow: FC<{ view: TenantView }> = ({ view }) => {
  const { tenant } = view;
  return (
    <tr id={rowId(tenant.id)} class="align-top">
      <td class="px-4 py-3">
        <a class="font-medium text-sky-700 hover:underline" href={`/admin/tenants/${tenant.id}`}>
          {tenant.name}
        </a>
        <p class="font-mono text-[11px] text-stone-400">{tenant.id}</p>
      </td>
      <td class="px-4 py-3">
        <StatusBadge status={tenant.status} />
      </td>
      <td class="px-4 py-3 text-stone-700">{tenant.provisioningState}</td>
      <td class="px-4 py-3">
        <BillingForm tenant={tenant} />
      </td>
      <td class="px-4 py-3 text-stone-700">{tenant.securityState}</td>
      <td class="px-4 py-3">
        <AuthorityBadge view={view} />
      </td>
      <td class="px-4 py-3">
        <RowActions tenant={tenant} />
      </td>
    </tr>
  );
};

const RowActions: FC<{ tenant: Tenant }> = ({ tenant }) => {
  const target = `#${rowId(tenant.id)}`;
  return (
    <div class="flex flex-wrap gap-1.5">
      {tenant.status === 'active' ? (
        <button
          type="button"
          class="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100"
          hx-post={`/admin/tenants/${tenant.id}/suspend`}
          hx-target={target}
          hx-swap="outerHTML"
          hx-confirm="Suspend this tenant? External actions stop immediately."
        >
          Suspend
        </button>
      ) : null}
      {tenant.status === 'suspended' || tenant.status === 'pending' ? (
        <button
          type="button"
          class="rounded-md border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100"
          hx-post={`/admin/tenants/${tenant.id}/resume`}
          hx-target={target}
          hx-swap="outerHTML"
        >
          {tenant.status === 'pending' ? 'Activate' : 'Resume'}
        </button>
      ) : null}
      {tenant.status !== 'archived' ? (
        <button
          type="button"
          class="rounded-md border border-stone-300 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
          hx-post={`/admin/tenants/${tenant.id}/archive`}
          hx-target={target}
          hx-swap="outerHTML"
          hx-confirm="Archive this tenant? This is terminal — it cannot be reactivated."
        >
          Archive
        </button>
      ) : (
        <span class="text-xs italic text-stone-400">archived</span>
      )}
    </div>
  );
};

const BillingForm: FC<{ tenant: Tenant }> = ({ tenant }) => (
  <form
    class="flex items-center gap-1"
    hx-post={`/admin/tenants/${tenant.id}/billing`}
    hx-target={`#${rowId(tenant.id)}`}
    hx-swap="outerHTML"
  >
    <select
      name="billing_state"
      class="rounded border border-stone-300 px-1.5 py-1 text-xs"
      hx-post={`/admin/tenants/${tenant.id}/billing`}
      hx-target={`#${rowId(tenant.id)}`}
      hx-swap="outerHTML"
      hx-trigger="change"
    >
      {BILLING_STATES.map((s) => (
        <option key={s} value={s} selected={s === tenant.billingState}>
          {s}
        </option>
      ))}
    </select>
  </form>
);

const ProvisionForm: FC = () => (
  <form
    class="mt-6 flex flex-wrap items-end gap-3 rounded-lg border border-stone-200 bg-white p-4 shadow-sm"
    hx-post="/admin/tenants"
    hx-target="#tenant-rows"
    hx-swap="outerHTML"
  >
    <label class="flex flex-col gap-1 text-sm">
      <span class="text-stone-600">Business name</span>
      <input
        class="rounded border border-stone-300 px-2 py-1.5 text-sm"
        type="text"
        name="name"
        placeholder="Acme Plumbing"
        required
      />
    </label>
    <label class="flex flex-col gap-1 text-sm">
      <span class="text-stone-600">Timezone (optional)</span>
      <input
        class="rounded border border-stone-300 px-2 py-1.5 text-sm"
        type="text"
        name="timezone"
        placeholder="America/Chicago"
      />
    </label>
    <button
      type="submit"
      class="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700"
    >
      Provision tenant
    </button>
  </form>
);

const TenantDetailPage: FC<{
  tenant: Tenant;
  authority: { allowed: boolean; reason?: string; detail: string };
  events: readonly {
    eventType: string;
    actor: string;
    occurredAt: Date;
    payload: Record<string, unknown>;
  }[];
  adminEmail: string;
}> = ({ tenant, authority, events, adminEmail }) => (
  <Shell title={`${tenant.name} · Reeve admin`}>
    <header class="flex items-baseline justify-between">
      <div>
        <a class="text-sm text-sky-700 hover:underline" href="/admin">
          ← All tenants
        </a>
        <h1 class="mt-1 text-2xl font-semibold">{tenant.name}</h1>
        <p class="font-mono text-xs text-stone-400">{tenant.id}</p>
      </div>
      <span class="text-sm text-stone-500">{adminEmail} · platform admin</span>
    </header>

    <section class="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
      <Stat label="Status">
        <StatusBadge status={tenant.status} />
      </Stat>
      <Stat label="Provisioning">{tenant.provisioningState}</Stat>
      <Stat label="Billing">{tenant.billingState}</Stat>
      <Stat label="Security">{tenant.securityState}</Stat>
    </section>

    <section
      class={`mt-6 rounded-lg border p-4 ${
        authority.allowed ? 'border-emerald-200 bg-emerald-50' : 'border-rose-200 bg-rose-50'
      }`}
    >
      <h2 class="text-sm font-semibold uppercase tracking-wide text-stone-600">
        Effective external authority
      </h2>
      <p
        class={`mt-1 text-lg font-semibold ${
          authority.allowed ? 'text-emerald-800' : 'text-rose-800'
        }`}
      >
        {authority.allowed ? 'Allowed' : 'Blocked'}
        {authority.reason ? (
          <span class="ml-2 rounded-full bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-900">
            {authority.reason}
          </span>
        ) : null}
      </p>
      <p class="mt-1 text-sm text-stone-700">{authority.detail}</p>
    </section>

    <section class="mt-6">
      <h2 class="text-sm font-semibold uppercase tracking-wide text-stone-600">
        Recent lifecycle audit events
      </h2>
      {events.length === 0 ? (
        <p class="mt-2 text-sm text-stone-500">No lifecycle transitions recorded yet.</p>
      ) : (
        <ul class="mt-2 divide-y divide-stone-100 rounded-lg border border-stone-200 bg-white text-sm">
          {events.map((e) => (
            <li key={`${e.eventType}-${e.occurredAt.toISOString()}`} class="px-4 py-2">
              <div class="flex items-baseline justify-between">
                <span class="font-medium text-stone-800">{e.eventType}</span>
                <span class="text-xs text-stone-400">{e.occurredAt.toISOString()}</span>
              </div>
              <p class="text-xs text-stone-500">
                {describeTransition(e.payload)} · by {e.actor}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  </Shell>
);

// ─── Small presentational components ───────────────────────────────────

const Shell: FC<{ title: string; children: unknown }> = ({ title, children }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title}</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@2.0.3" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto max-w-5xl px-4 py-8">{children}</main>
    </body>
  </html>
);

const Stat: FC<{ label: string; children: unknown }> = ({ label, children }) => (
  <div class="rounded-lg border border-stone-200 bg-white p-3 shadow-sm">
    <p class="text-xs uppercase tracking-wide text-stone-500">{label}</p>
    <p class="mt-1 text-base font-medium text-stone-800">{children}</p>
  </div>
);

const StatusBadge: FC<{ status: TenantStatus }> = ({ status }) => {
  const tone =
    status === 'active'
      ? 'bg-emerald-100 text-emerald-800'
      : status === 'pending'
        ? 'bg-sky-100 text-sky-800'
        : status === 'suspended'
          ? 'bg-amber-100 text-amber-900'
          : 'bg-stone-200 text-stone-600';
  return <span class={`rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{status}</span>;
};

const AuthorityBadge: FC<{ view: TenantView }> = ({ view }) =>
  view.allowed ? (
    <span class="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">
      allowed
    </span>
  ) : (
    <span
      class="rounded-full bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-900"
      title={view.authorityDetail}
    >
      blocked{view.authorityReason ? ` · ${view.authorityReason}` : ''}
    </span>
  );

const ErrorBanner: FC<{ message: string }> = ({ message }) => (
  <div class="rounded-md border border-rose-300 bg-rose-50 p-3 text-sm text-rose-800">
    {message}
  </div>
);

const NotFoundFragment: FC = () => (
  <div class="rounded-md border border-stone-300 bg-white p-3 text-sm text-stone-600">
    Tenant not found.
  </div>
);

const NotFoundPage: FC = () => (
  <Shell title="Not found · Reeve admin">
    <p class="text-sm text-stone-600">Tenant not found.</p>
    <a class="mt-2 inline-block text-sm text-sky-700 hover:underline" href="/admin">
      ← All tenants
    </a>
  </Shell>
);

// ─── Helpers ───────────────────────────────────────────────────────────

function rowId(id: TenantId): string {
  return `tenant-${id}`;
}

function readString(value: FormDataEntryValue | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function describeTransition(payload: Record<string, unknown>): string {
  const from = typeof payload.from === 'string' ? payload.from : '?';
  const to = typeof payload.to === 'string' ? payload.to : '?';
  const reason = typeof payload.reason === 'string' ? ` (${payload.reason})` : '';
  return `${from} → ${to}${reason}`;
}

// Map a thrown error to an HTTP status for the HTMX swap. Authority denial →
// 403; illegal transition / not-found → 409 / 404; everything else → 500.
function mapErrorStatus(err: unknown): 400 | 403 | 404 | 409 | 500 {
  if (err instanceof LifecycleAuthorityError) return 403;
  if (err instanceof IllegalLifecycleTransitionError) return 409;
  if (err instanceof TenantNotFoundError) return 404;
  return 500;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Unknown error';
}
