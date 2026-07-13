// Software-factory demo-link redemption (plan 06, Phase 3 — the click-through
// half of the demo substrate). GET /factory/demo/:tenantId?owner=…&token=…
// is the handler for the URL mintDemoLink produces; without it a demo link is
// minted but unredeemable, which breaks the factory's live-proof loop
// (doctrine non-negotiable 7 — doneness = live end-to-end validation).
//
// AUTH MODEL (deliberate): the signed expiring token IS the credential — a
// bearer capability scoped to one disposable demo tenant (link.ts). This route
// does NOT mint an operator session, because:
//   - the demo tenant has NO operator (provision.ts mints tenant + module +
//     seed; the seed corpus is customers/messages/actions only), so there is
//     no principal a session could bind to;
//   - a session cookie (90-day max-age) would outlive the link's 30-minute
//     TTL and the reaper's teardown — access must die WITH the capability;
//   - minting state on an unauthenticated GET would be a write on a read.
// Instead every GET re-verifies the token (active + unexpired, owner-scoped
// under RLS) and renders a READ-ONLY server-rendered summary of the demo
// tenant: the enabled module (gap-7 per-tenant enablement), the seeded
// customers, and the pending agent actions. Expiry/teardown therefore revokes
// access on the very next request.
//
// FAILURE MODE (uniform, fail-closed): missing params, malformed ids, a
// forged/expired token, a torn-down demo, and a token presented against the
// wrong tenant path all render the SAME plain error page with the SAME status
// — the caller cannot distinguish "bad token" from "expired demo" from
// "unknown tenant", and no request data is echoed back. The true reason goes
// to the structured log only.
//
// Module boundaries: web/factory → factory/ is the sanctioned direction
// (factory-not-web); reads go through persistence helpers that each run under
// withTenant(demo tenant) so RLS scopes every query. No client JS required —
// the page is complete server-rendered HTML (htmx={false}).

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { FC } from 'hono/jsx';
import { tenantId as toTenantId } from '../../domain/types.js';
import { isUuid } from '../../domain/uuid.js';
import { verifyDemoToken } from '../../factory/demo/link.js';
import { logger } from '../../observability/logger.js';
import { type Action, listPendingActions } from '../../persistence/actions.js';
import { type CustomerListItem, listCustomerSummaries } from '../../persistence/customers.js';
import type { FactoryDemoRecord } from '../../persistence/factory-demos.js';
import { listEnabledModules } from '../../persistence/tenant-module-enablement.js';
import {
  Badge,
  Callout,
  DataList,
  Page,
  PageHeader,
  Section,
  Table,
} from '../design/components/index.js';
import { Shell } from '../design/shell.js';

// A real token is 43 chars of base64url (32 bytes). Anything wildly longer is
// garbage — reject before hashing so an attacker can't make us digest megabytes.
const MAX_TOKEN_LENGTH = 128;

export function factoryDemoRoutes(): Hono {
  const app = new Hono();

  // GET /factory/demo/:tenantId — redeem a minted demo link. Token-gated
  // public route: no operator session is required or created.
  app.get('/factory/demo/:tenantId', async (c) => {
    const pathTenant = c.req.param('tenantId');
    const owner = c.req.query('owner') ?? '';
    const token = c.req.query('token') ?? '';

    // Shape guards BEFORE any DB touch: a non-uuid owner/tenant would only
    // produce a Postgres cast error inside withTenant (a 500), and an
    // oversized token wastes hashing. All shape failures take the uniform
    // rejection path — indistinguishable from a bad token by design.
    if (
      !isUuid(pathTenant) ||
      !isUuid(owner) ||
      token.length === 0 ||
      token.length > MAX_TOKEN_LENGTH
    ) {
      logger.warn({ reason: 'malformed_request' }, 'factory-demo: link rejected');
      return rejected(c);
    }

    // Possession proof: hash the presented token and look for an ACTIVE,
    // UNEXPIRED demo under the owner's RLS context (link.ts). Forged,
    // expired, and torn-down all resolve to null here.
    const verified = await verifyDemoToken({ ownerTenantId: toTenantId(owner), token });
    if (!verified) {
      logger.warn(
        { demoTenantParam: pathTenant, reason: 'token_not_live' },
        'factory-demo: link rejected',
      );
      return rejected(c);
    }

    // Path binding: the token names ONE demo tenant. Presenting a valid token
    // against a different tenant's path must not render that tenant's page —
    // the token, not the URL path, is authoritative. Case-insensitive because
    // uuids compare that way.
    if (verified.demoTenantRef.toLowerCase() !== pathTenant.toLowerCase()) {
      logger.warn(
        { demoId: verified.demo.id, reason: 'path_mismatch' },
        'factory-demo: link rejected',
      );
      return rejected(c);
    }

    // Read-only summary of the demo tenant, every query under
    // withTenant(demo tenant) inside the persistence helpers (RLS-scoped).
    const demoTenant = verified.demoTenantRef;
    const [modules, customers, pendingActions] = await Promise.all([
      listEnabledModules(demoTenant),
      listCustomerSummaries(demoTenant, 50),
      listPendingActions(demoTenant, { limit: 50 }),
    ]);

    logger.info(
      {
        demoId: verified.demo.id,
        demoTenantRef: demoTenant,
        pluginId: verified.demo.pluginId,
      },
      'factory-demo: link redeemed',
    );

    return c.html(
      <DemoPage
        demo={verified.demo}
        modules={modules}
        customers={customers}
        actions={pendingActions}
      />,
    );
  });

  return app;
}

// The single rejection path. Same page, same status, no echoed request data —
// a caller cannot tell a forged token from an expired demo from a bad tenant.
function rejected(c: Context): Response | Promise<Response> {
  return c.html(<RejectedPage />, 404);
}

// =====================================================================
// Render — composes governed .rv-* library components only (no utilities;
// this file is NOT on the pre-migration allow-list and must stay clean).
// =====================================================================

const RejectedPage: FC = () => (
  <Shell
    title="Demo unavailable — Reeve"
    htmx={false}
    head={
      <>
        <meta name="robots" content="noindex,nofollow" />
        {/* The bearer token rides in the query string; never let it leak via
            Referer to the shell's CDN assets or any outbound navigation. */}
        <meta name="referrer" content="no-referrer" />
      </>
    }
  >
    <Page>
      <Callout tone="caution" title="This demo link is not available">
        <p>
          The link may be invalid, may have expired, or the demo it pointed to may have been torn
          down. Demo links stop working at their expiry time. Request a fresh link from the factory
          submission that created the demo.
        </p>
      </Callout>
    </Page>
  </Shell>
);

const DemoPage: FC<{
  readonly demo: FactoryDemoRecord;
  readonly modules: readonly string[];
  readonly customers: readonly CustomerListItem[];
  readonly actions: readonly Action[];
}> = ({ demo, modules, customers, actions }) => (
  <Shell
    title="Module demo — Reeve"
    htmx={false}
    head={
      <>
        <meta name="robots" content="noindex,nofollow" />
        {/* The bearer token rides in the query string; never let it leak via
            Referer to the shell's CDN assets or any outbound navigation. */}
        <meta name="referrer" content="no-referrer" />
      </>
    }
  >
    <PageHeader brand="Reeve" title="Module demo" context={`Evaluating ${demo.pluginId}`} />
    <Page>
      <Callout tone="positive" title="Demo access verified">
        <p>
          This link grants read-only access to a disposable demo tenant with the module under review
          enabled for it alone. Access ends when the link expires or the demo is torn down.
        </p>
      </Callout>

      <Section
        id="demo-overview"
        title="This demo"
        description="A fresh, disposable tenant seeded with deterministic data; the module under review is enabled for this tenant only."
      >
        <DataList
          entries={[
            { term: 'Module', value: demo.pluginId, mono: true },
            { term: 'Demo tenant', value: demo.demoTenantRef ?? '—', mono: true },
            {
              term: 'Status',
              value: <Badge tone="positive">{demo.status}</Badge>,
            },
            { term: 'Link expires', value: demo.expiresAt.toISOString(), mono: true },
          ]}
        />
      </Section>

      <Section
        id="demo-modules"
        title="Modules enabled for this tenant"
        description="Per-tenant enablement: these contributions apply to this demo tenant and are invisible to every other tenant."
      >
        <Table
          columns={[{ key: 'module', label: 'Module' }]}
          rows={modules.map((m) => ({ key: m, cells: { module: m } }))}
          emptyLabel="No modules are enabled for this demo tenant."
        />
      </Section>

      <Section
        id="demo-customers"
        title="Seeded customers"
        description="The deterministic demo corpus — the same data every time this demo is provisioned."
      >
        <Table
          columns={[
            { key: 'name', label: 'Customer' },
            { key: 'contact', label: 'Contact' },
            { key: 'status', label: 'Status' },
          ]}
          rows={customers.map((cust) => ({
            key: cust.id,
            cells: {
              name: cust.displayName ?? '(unnamed)',
              contact: cust.primaryContact ?? '—',
              status: cust.status,
            },
          }))}
          emptyLabel="No customers seeded yet."
        />
      </Section>

      <Section
        id="demo-actions"
        title="Pending agent actions"
        description="What the agent has proposed inside the demo tenant and is holding for review."
      >
        <Table
          columns={[
            { key: 'type', label: 'Action' },
            { key: 'reviewClass', label: 'Review class' },
            { key: 'proposed', label: 'Proposed content' },
          ]}
          rows={actions.map((action) => ({
            key: action.id,
            cells: {
              type: action.actionType,
              reviewClass: <Badge tone="info">{action.reviewClass}</Badge>,
              proposed: proposedContent(action),
            },
          }))}
          emptyLabel="No pending actions in this demo."
        />
      </Section>
    </Page>
  </Shell>
);

// The human-readable heart of a proposed action, when the payload carries one.
function proposedContent(action: Action): string {
  const body = action.payload.body;
  return typeof body === 'string' && body.length > 0 ? body : '—';
}
