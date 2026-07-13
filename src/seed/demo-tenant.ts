// Standalone demo-tenant provisioner — the reusable core behind the
// `seed:demo` CLI (src/bin/seed-demo.ts).
//
// One call mints a self-contained, seeded demo that a person can click into:
//   1. a fresh active/ready/active/healthy DEMO TENANT (createTenant), named
//      'Demo — <archetype label>';
//   2. made SEND-CAPABLE (provisionSeedTenant) so the demo can actually ship
//      the seeded approved actions;
//   3. a DEMO OWNER OPERATOR inserted tenant-scoped and audited atomically with
//      its creation via emitEventIn (single owner-fact + audit in one txn);
//   4. the rich long-tail-history corpus seeded INTO this tenant (customers /
//      messages / actions across daysAgo buckets, plus PENDING review-queue
//      actions so the ActionCard demo has content) via the same buildSeedContext
//      + registered generator the corpus orchestrator uses;
//   5. a login MAGIC LINK issued for the demo operator (issueMagicLink), whose
//      full clickable URL is returned to the caller once.
//
// IDEMPOTENCY (where practical): the demo operator's email is the natural key.
// Re-running with the same email SHORT-CIRCUITS — it reuses the existing demo
// tenant + operator (no second tenant, no duplicated corpus rows, which would
// otherwise pile up because actions do NOT dedup) and only mints a fresh login
// link. A genuinely new demo needs a distinct email (the default is derived
// from the archetype, so different archetypes get different demos).
//
// This module lives in src/seed/ (not src/factory/) so it depends only on
// persistence + the seed harness; the factory layer depends on seed, never the
// other way around.

import type { OperatorId, TenantId } from '../domain/types.js';
import { customerId as toCustomerId, operatorId as toOperatorId } from '../domain/types.js';
import { getVertical } from '../domain/vertical-catalog.js';
import { logger } from '../observability/logger.js';
import { customerCount, queueDepth } from '../persistence/analyst-projections.js';
import { listCustomers } from '../persistence/customers.js';
import { emitEventIn } from '../persistence/events.js';
import { issueMagicLink } from '../persistence/magic-links.js';
import { lookupOperatorByEmail } from '../persistence/operators.js';
import { withTenant } from '../persistence/tenant-context.js';
import { seedPublicProfileFromVertical } from '../persistence/tenant-public-profile-seeder.js';
import { createTenant, setTenantPublicContact } from '../persistence/tenants.js';
import { type CreateTicketArgs, createTicket } from '../persistence/tickets.js';
import { buildSeedContext } from './corpus.js';
// Side-effect import: register every first-party generator before we resolve
// one by id (the same "import for registration" shape corpus.ts uses).
import './generators/index.js';
import { provisionSeedTenant } from './provision.js';
import { getSeedGenerator } from './registry.js';

// The rich, temporally-varied flagship corpus — old and new customers, shipped
// and PENDING actions, revenue across the timeline. This is what makes the demo
// console look lived-in rather than empty.
export const DEMO_GENERATOR_ID = 'long-tail-history';

// Fixed master seed so a plain provision is reproducible run over run. Override
// per-demo via args.masterSeed (still deterministic, just a distinct corpus).
export const DEMO_MASTER_SEED = 'reeve-demo-v1';

// Demo login links live longer than a normal 15-minute sign-in link: a demo is
// something you hand to someone to click later, not a same-session sign-in.
export const DEMO_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Window (days) over which we report "recent" customers in the summary/result.
const STAT_WINDOW_DAYS = 30;

// Audit actor for the operator-provision event. Namespaced so it is greppable
// and never collides with a real operator/plugin actor.
const DEMO_ACTOR = 'system:seed-demo';

// Reserved local-part prefix for auto-derived demo emails. Kept distinctive so
// demo operators are trivially identifiable (and never a real customer email).
const DEMO_EMAIL_DOMAIN = 'reeve.tools';

export interface ProvisionDemoTenantArgs {
  // Vertical archetype id (e.g. 'plumbing', 'therapy', 'salon'). Resolved
  // against the vertical catalog; an unknown id is the caller's error (the CLI
  // validates before calling).
  readonly archetype: string;
  // Public base URL the login link is built against (e.g. https://app.reeve.tools).
  readonly baseUrl: string;
  // Demo owner operator email. If omitted, derived as demo+<archetype>@reeve.tools.
  readonly email?: string;
  // Owner display name. Defaults to a readable label from the archetype.
  readonly displayName?: string;
  // Deterministic corpus master seed. Defaults to DEMO_MASTER_SEED.
  readonly masterSeed?: string;
  // Which registered generator to seed with. Defaults to the rich flagship.
  readonly generatorId?: string;
  // Injected clock for reproducible temporal offsets. Defaults to now.
  readonly now?: Date;
  // Magic-link TTL. Defaults to DEMO_LINK_TTL_MS.
  readonly linkTtlMs?: number;
}

export interface DemoProvisionResult {
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly operatorId: OperatorId;
  readonly operatorEmail: string;
  // The full, clickable one-time login URL (carries the magic-link token). This
  // is the demo link. The token is a login capability for the demo operator ONLY.
  readonly loginUrl: string;
  // The raw magic-link token (== the token embedded in loginUrl). Exposed so a
  // caller/test can redeem it; it is not an additional secret beyond loginUrl.
  readonly magicLinkToken: string;
  readonly magicLinkExpiresAt: Date;
  // True when an existing demo (matched by email) was reused instead of minted.
  readonly reused: boolean;
  // Per-tenant generator entity counts (empty on a reuse — nothing was seeded).
  readonly generatorCounts: Readonly<Record<string, number>>;
  // Live projection snapshots (computed on both fresh + reuse) for the summary
  // and for the integration test's "corpus is present" assertions.
  readonly customersTotal: number;
  readonly customersRecent: number;
  readonly pendingActions: number;
}

// Derive the default demo email for an archetype. Plus-addressed under a fixed
// domain so it is a KNOWN operator email (magic-link login only resolves for
// known operators) and obviously a demo.
export function defaultDemoEmail(archetype: string): string {
  return `demo+${archetype}@${DEMO_EMAIL_DOMAIN}`;
}

function trimTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function loginUrlFor(baseUrl: string, token: string): string {
  // EXACTLY the shape src/web/auth/flows.ts mints + the /auth/verify route
  // redeems, so the printed link works against the deployed app unchanged.
  return `${trimTrailingSlash(baseUrl)}/auth/verify?token=${encodeURIComponent(token)}`;
}

function archetypeLabel(archetype: string): string {
  return getVertical(archetype)?.label ?? archetype;
}

// Insert the demo OWNER operator and emit its audit event in ONE transaction,
// tenant-scoped via withTenant (RLS enforced). The insert + emitEventIn commit
// or roll back together, so the owner fact never exists without its audit.
async function createAuditedDemoOwner(args: {
  readonly tenantId: TenantId;
  readonly email: string;
  readonly displayName: string;
  readonly now: Date;
}): Promise<OperatorId> {
  const id = await withTenant(args.tenantId, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO operators (tenant_id, email, display_name, status, role, joined_at)
       VALUES ($1, $2, $3, 'active', 'owner', $4)
       RETURNING id`,
      [args.tenantId, args.email, args.displayName, args.now],
    );
    const row = result.rows[0];
    if (!row) throw new Error('seed-demo: insert owner operator returned no row');
    await emitEventIn(client, args.tenantId, {
      eventType: 'demo_operator_provisioned',
      actor: DEMO_ACTOR,
      payload: { operator_id: row.id, email: args.email, role: 'owner' },
    });
    return row.id;
  });
  return toOperatorId(id);
}

async function mintLoginLink(args: {
  readonly email: string;
  readonly baseUrl: string;
  readonly ttlMs: number;
}): Promise<{ readonly token: string; readonly loginUrl: string; readonly expiresAt: Date }> {
  const issued = await issueMagicLink({
    email: args.email,
    purpose: 'login',
    ttlMs: args.ttlMs,
  });
  return {
    token: issued.token,
    loginUrl: loginUrlFor(args.baseUrl, issued.token),
    expiresAt: issued.expiresAt,
  };
}

// Mark onboarding COMPLETE so the demo opens straight into the operator console
// instead of the 8-step setup wizard. The web routes gate on completedAt
// (src/web/onboarding/routes.tsx); a demo represents an established business, so
// all 8 steps are recorded done. Idempotent.
async function markOnboardingComplete(tenantId: TenantId, now: Date): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO tenant_onboarding_state (tenant_id, current_step, completed_steps, completed_at)
         VALUES ($1, 8, ARRAY[1,2,3,4,5,6,7,8]::integer[], $2)
       ON CONFLICT (tenant_id) DO UPDATE
         SET current_step = 8,
             completed_steps = ARRAY[1,2,3,4,5,6,7,8]::integer[],
             completed_at = COALESCE(tenant_onboarding_state.completed_at, EXCLUDED.completed_at)`,
      [tenantId, now],
    );
  });
}

// Per-archetype ticket copy so the demo's open tickets read like the actual
// business. Archetypes without bespoke copy get plausible generic trade copy.
function demoTicketCopy(archetype: string): readonly Omit<CreateTicketArgs, 'customerId'>[] {
  switch (archetype) {
    case 'hvac':
      // The flagship demo: a Texas HVAC shop in summer.
      return [
        {
          title: 'Send the quote for the new AC condenser',
          description:
            'Customer asked for a written estimate on replacing their condenser — send it and confirm install timing.',
          priority: 'medium',
        },
        {
          title: 'Return this morning’s missed call — AC blowing warm air',
          description:
            'Voicemail says the AC is blowing warm air. Call back before the afternoon heat; likely same-day emergency.',
          priority: 'urgent',
        },
        {
          title: 'Schedule the fall furnace tune-ups',
          description:
            'Maintenance-contract customers are due for seasonal tune-ups — start booking the route.',
          priority: 'medium',
        },
      ];
    case 'plumbing':
      return [
        {
          title: 'Follow up on the water-heater quote',
          description: 'Customer asked for a written estimate — send it and confirm timing.',
          priority: 'medium',
        },
        {
          title: 'Reschedule the Tuesday afternoon visit',
          description: 'Customer wants to move to later in the week — check the calendar.',
          priority: 'high',
        },
        {
          title: 'Return this morning’s missed call',
          description: 'Voicemail about a recurring drain issue — call the customer back.',
          priority: 'medium',
        },
      ];
    default:
      return [
        {
          title: 'Send the written estimate the customer asked for',
          description: 'Customer requested a written quote — send it and confirm timing.',
          priority: 'medium',
        },
        {
          title: 'Reschedule this week’s visit',
          description: 'Customer asked to move their appointment — check the calendar.',
          priority: 'high',
        },
        {
          title: 'Return this morning’s missed call',
          description: 'Voicemail from a customer — call them back.',
          priority: 'medium',
        },
      ];
  }
}

// Populate the AUXILIARY operator surfaces so a demo lands on populated pages,
// not empty ones: the public profile (tagline / services / FAQs), business hours
// + public contact, and a few open support tickets linked to seeded customers.
async function seedDemoSurfaces(spec: {
  readonly tenantId: TenantId;
  readonly archetype: string;
  readonly contactEmail: string;
}): Promise<number> {
  await seedPublicProfileFromVertical(spec.tenantId, spec.archetype, {
    recordFallbackTicket: false,
  });
  await setTenantPublicContact(spec.tenantId, {
    hoursText: 'Mon–Fri 8am–6pm · Sat 9am–2pm · Closed Sunday',
    contactEmail: spec.contactEmail,
    contactPhone: '+1 (555) 010-2000',
  });
  const customers = await listCustomers(spec.tenantId);
  const tickets: CreateTicketArgs[] = demoTicketCopy(spec.archetype).map((copy, i) => {
    const customer = customers[i];
    return { ...copy, ...(customer ? { customerId: toCustomerId(customer.id) } : {}) };
  });
  for (const ticket of tickets) {
    await createTicket(spec.tenantId, ticket);
  }
  return tickets.length;
}

// Provision (or reuse) a seeded demo tenant + owner operator and mint a login
// link. Idempotent by operator email.
export async function provisionDemoTenant(
  args: ProvisionDemoTenantArgs,
): Promise<DemoProvisionResult> {
  const now = args.now ?? new Date();
  const email = args.email ?? defaultDemoEmail(args.archetype);
  const masterSeed = args.masterSeed ?? DEMO_MASTER_SEED;
  const generatorId = args.generatorId ?? DEMO_GENERATOR_ID;
  const ttlMs = args.linkTtlMs ?? DEMO_LINK_TTL_MS;
  const label = archetypeLabel(args.archetype);
  const displayName = args.displayName ?? `${label} Demo Owner`;

  // Idempotency: if a demo operator with this email already exists, reuse its
  // demo tenant. A re-seed would duplicate un-deduped actions, so we skip
  // creation + seeding entirely and only mint a fresh login link.
  const existing = await lookupOperatorByEmail(email);
  if (existing) {
    const tenantId = existing.tenantId;
    const [customers, queue, link] = await Promise.all([
      customerCount(tenantId, STAT_WINDOW_DAYS),
      queueDepth(tenantId),
      mintLoginLink({ email, baseUrl: args.baseUrl, ttlMs }),
    ]);
    logger.info(
      { tenantId, operatorId: existing.id, email },
      'seed-demo: reused existing demo tenant',
    );
    return {
      tenantId,
      tenantName: `Demo — ${label}`,
      operatorId: existing.id,
      operatorEmail: email,
      loginUrl: link.loginUrl,
      magicLinkToken: link.token,
      magicLinkExpiresAt: link.expiresAt,
      reused: true,
      generatorCounts: {},
      customersTotal: customers.total,
      customersRecent: customers.newWithinDays,
      pendingActions: queue.total,
    };
  }

  const generator = getSeedGenerator(generatorId);
  if (!generator) {
    throw new Error(`seed-demo: no seed generator registered for id '${generatorId}'`);
  }

  // 1. Fresh, fully-wired demo tenant so the console works end-to-end.
  //    The flagship demo is a Texas-based business, so Central time.
  const tenant = await createTenant({
    name: `Demo — ${label}`,
    timezone: 'America/Chicago',
    status: 'active',
    provisioningState: 'ready',
    billingState: 'active',
    securityState: 'healthy',
  });

  // 2. Make it send-capable (baseline Google/Telnyx creds + security reconcile).
  await provisionSeedTenant(tenant.id);

  // 3. Owner operator + atomic audit.
  const operatorId = await createAuditedDemoOwner({
    tenantId: tenant.id,
    email,
    displayName,
    now,
  });

  // 4. Mark onboarding complete so the demo opens in the working console, not
  //    the 8-step setup wizard (the web routes gate on completedAt).
  await markOnboardingComplete(tenant.id, now);

  // 5. Seed the rich corpus INTO this tenant (deterministic).
  const ctx = buildSeedContext({
    masterSeed,
    index: 0,
    archetypeId: args.archetype,
    tenantId: tenant.id,
    now,
  });
  const seedResult = await generator.seed(ctx);

  // 6. Populate the auxiliary surfaces (public profile, hours, tickets) so the
  //    demo lands on populated Tickets / Public-profile pages, not empty ones.
  await seedDemoSurfaces({ tenantId: tenant.id, archetype: args.archetype, contactEmail: email });

  // 7. Mint the login link + snapshot live projections for the summary.
  const [customers, queue, link] = await Promise.all([
    customerCount(tenant.id, STAT_WINDOW_DAYS),
    queueDepth(tenant.id),
    mintLoginLink({ email, baseUrl: args.baseUrl, ttlMs }),
  ]);

  logger.info(
    { tenantId: tenant.id, operatorId, email, counts: seedResult.counts },
    'seed-demo: provisioned new demo tenant',
  );

  return {
    tenantId: tenant.id,
    tenantName: tenant.name,
    operatorId,
    operatorEmail: email,
    loginUrl: link.loginUrl,
    magicLinkToken: link.token,
    magicLinkExpiresAt: link.expiresAt,
    reused: false,
    generatorCounts: seedResult.counts,
    customersTotal: customers.total,
    customersRecent: customers.newWithinDays,
    pendingActions: queue.total,
  };
}
