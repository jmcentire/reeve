// Idempotent demo provisioning (plan 06, Phase 3 — DEFAULT shared-demo-tenant
// path).
//
// provisionDemo mints a FRESH, DISPOSABLE demo tenant, enables the submission's
// module for THAT tenant only (gap-7 per-tenant enablement), seeds it with a
// small deterministic corpus, mints a signed expiring link, and writes the
// factory_demos row. Because the core is shard-agnostic and modules are
// additive-only + per-tenant-enable, the demo cannot affect other tenants or
// core, and the tenant is disposable.
//
// IDEMPOTENCY (mirrors src/jobs/provision-tenant.ts):
//   - the factory_demos row (UNIQUE(owner tenant, submission)) is the DURABLE
//     "already provisioned" anchor — checked FIRST; a re-fire short-circuits and
//     returns the SAME demo (no second tenant). This is the vault-sender_number
//     analogue in provision-tenant.ts.
//   - recordOperation(opId='factory-demo:<submissionId>') wraps the mint+write
//     as the CONCURRENCY claim so two simultaneous first-fires cannot BOTH mint;
//     the loser gets OperationOwnershipLost and re-reads the row. A check-then-do
//     re-read at the top of the claimed fn covers the window where the winner
//     finished (op → 'done', which no longer blocks the claim's partial index)
//     between the loser's outer check and its claim.
//   - recovery strategy is 'quarantine': minting a tenant is NOT idempotent, so
//     an auto-retry could orphan a disposable tenant; a mid-provision crash goes
//     to human review instead. Orphans are low-harm and the reaper reclaims any
//     that made it into a factory_demos row.
//
// The escalate path (isolated Fly Machine + Neon branch, for modules declaring
// migrations/scheduledWork) is INFRA-GATED and out of scope for this slice.

import { loadEnv } from '../../config/env.js';
import type { TenantId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import {
  OperationOwnershipLost,
  lookupOperation,
  recordOperation,
  registerOperation,
} from '../../observability/operations/index.js';
import {
  type FactoryDemoRecord,
  createDemo,
  findDemoBySubmission,
  markDemoStatus,
} from '../../persistence/factory-demos.js';
import { enableModule } from '../../persistence/tenant-module-enablement.js';
import { createTenant } from '../../persistence/tenants.js';
import { type MintedDemoLink, mintDemoLink } from './link.js';
import { DEFAULT_DEMO_ARCHETYPE, seedDemo } from './seed.js';

// Op kind under which the (non-idempotent) demo mint is claimed. Quarantine-only
// recovery: a stranded row goes to human review, never an auto re-mint.
export const PROVISION_DEMO_OP_KIND = 'reeve.factory.demo.provision';

function demoOpId(submissionId: string): string {
  return `factory-demo:${submissionId}`;
}

// Guard on the REGISTRY (not a module-local boolean) so this is robust under
// vitest's shared-module-state (isolate=false): if another test cleared the
// operation registry, a defensive re-call re-registers instead of no-opping.
export function registerProvisionDemoOpKind(): void {
  if (lookupOperation(PROVISION_DEMO_OP_KIND)) return;
  registerOperation({
    opKind: PROVISION_DEMO_OP_KIND,
    // Never invoked: 'quarantine' recovery makes the reconciler mark the row
    // quarantined without calling execute (a re-mint is unsafe). Present only
    // to satisfy OperationDefinition; throws loudly if ever reached.
    execute: async () => {
      throw new Error(
        `${PROVISION_DEMO_OP_KIND}: not auto-recoverable (quarantine-only); a stranded demo provision is for human review`,
      );
    },
    recovery: { kind: 'quarantine' },
  });
}

registerProvisionDemoOpKind();

// Thrown when the provisioning claim is lost — a concurrent run owns this
// submission's demo mint. The caller must NOT re-mint; retry once the winner
// finishes (its factory_demos row will then short-circuit).
export class DemoProvisioningInFlightError extends Error {
  constructor(readonly submissionId: string) {
    super(
      `provisionDemo: demo provisioning already in flight for submission ${submissionId}; not minting a second demo`,
    );
    this.name = 'DemoProvisioningInFlightError';
  }
}

export interface ProvisionDemoArgs {
  readonly submissionId: string;
  // The plugin/module ('namespace.name') to enable for the demo tenant only.
  readonly pluginId: string;
  // The OWNER tenant requesting the demo (RLS owner of the factory_demos row).
  readonly ownerTenantId: TenantId;
  // Vertical archetype to seed (default: general_services).
  readonly archetype?: string;
  // Demo instance base URL (default: env.REEVE_BASE_URL). The escalate path
  // would use a dedicated FACTORY_DEMO_BASE_URL; the shared path reuses the app.
  readonly baseUrl?: string;
  readonly ttlMs?: number;
  readonly now?: Date;
  // Audit actor (default: a system marker).
  readonly actor?: string;
}

export interface ProvisionDemoResult {
  readonly demo: FactoryDemoRecord;
  // The one-time signed link (raw token + fullUrl). Present ONLY on the initial
  // provision; null on an idempotent re-fire (the raw token is hash-only at rest
  // and cannot be reproduced — a fresh link is a separate "resend" op).
  readonly link: MintedDemoLink | null;
}

// Provision (or return the existing) demo for a submission. Idempotent.
export async function provisionDemo(args: ProvisionDemoArgs): Promise<ProvisionDemoResult> {
  const { ownerTenantId, submissionId } = args;

  // Authoritative idempotency check FIRST (the vault analogue).
  const existing = await findDemoBySubmission(ownerTenantId, submissionId);
  if (existing) {
    logger.info(
      { ownerTenantId, submissionId, demoId: existing.id },
      'provisionDemo: already provisioned',
    );
    return { demo: existing, link: null };
  }

  try {
    return await recordOperation({
      opId: demoOpId(submissionId),
      opKind: PROVISION_DEMO_OP_KIND,
      tenantId: ownerTenantId,
      payload: { submissionId, pluginId: args.pluginId, ownerTenantId },
      fn: async () => doProvisionDemo(args),
    });
  } catch (err) {
    if (err instanceof OperationOwnershipLost) {
      // A concurrent run owns (or owned) the mint. Do NOT mint. Re-read: if the
      // winner already wrote the row, return it (idempotent); else surface a
      // typed in-flight signal so the caller retries later.
      const now = await findDemoBySubmission(ownerTenantId, submissionId);
      if (now) return { demo: now, link: null };
      logger.warn(
        { ownerTenantId, submissionId },
        'provisionDemo: provisioning claim lost (concurrent run); not minting',
      );
      throw new DemoProvisioningInFlightError(submissionId);
    }
    throw err;
  }
}

// The mint core — runs inside the operation-manifest claim. check-then-do at the
// top guards against a winner that finished between the outer check and this
// claim.
async function doProvisionDemo(args: ProvisionDemoArgs): Promise<ProvisionDemoResult> {
  const { ownerTenantId, submissionId, pluginId } = args;
  const actor = args.actor ?? 'system:factory-demo';

  const alreadyThere = await findDemoBySubmission(ownerTenantId, submissionId);
  if (alreadyThere) {
    return { demo: alreadyThere, link: null };
  }

  const baseUrl = args.baseUrl ?? loadEnv().REEVE_BASE_URL;
  const now = args.now ?? new Date();

  // 1. Mint a fresh, fully-wired disposable demo tenant (active/ready/active/
  //    healthy) so the demo actually works end-to-end.
  const demoTenant = await createTenant({
    name: `demo-${submissionId.slice(0, 8)}`,
    status: 'active',
    provisioningState: 'ready',
    billingState: 'active',
    securityState: 'healthy',
  });

  // 2. Mint the signed expiring link (hash-only at rest; raw token returned once).
  const link = mintDemoLink({
    baseUrl,
    ownerTenantId,
    demoTenantRef: demoTenant.id,
    ...(args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : {}),
    now,
  });

  // 3. Write the factory_demos row (the durable anchor) — 'provisioning' so a
  //    crash before step 6 leaves a reaper-visible row (reaped on TTL).
  const demo = await createDemo(ownerTenantId, {
    submissionId,
    pluginId,
    demoTenantRef: demoTenant.id,
    url: link.url,
    tokenHash: link.tokenHash,
    expiresAt: link.expiresAt,
    demoKind: 'shared_tenant',
    status: 'provisioning',
    actor,
  });

  // 4. Enable the module for THE DEMO TENANT ONLY (gap-7). Its contributions
  //    apply for this tenant and are invisible to every other tenant.
  await enableModule(demoTenant.id, { pluginId, actor: `factory-demo:${ownerTenantId}` });

  // 5. Seed the demo tenant deterministically (small corpus).
  await seedDemo(demoTenant.id, args.archetype ?? DEFAULT_DEMO_ARCHETYPE, { now });

  // 6. Flip to 'active' — the demo is now live + clickable.
  const activeDemo = await markDemoStatus(ownerTenantId, demo.id, 'active', actor);

  logger.info(
    { ownerTenantId, submissionId, demoId: activeDemo.id, demoTenantRef: demoTenant.id },
    'provisionDemo: provisioned new demo',
  );
  return { demo: activeDemo, link };
}
