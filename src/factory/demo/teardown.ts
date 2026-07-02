// Demo teardown + TTL reaper (plan 06, Phase 3).
//
// teardownDemo disposes one demo: disables the module for the disposable demo
// tenant, archives that tenant (a terminal, honest lifecycle state — NOT a hard
// delete, so the enablement + audit rows survive), and marks the factory_demos
// row 'torn_down'. Each mutation carries its own atomic audit event.
//
// reapExpiredDemos guarantees NO demo outlives its TTL even if the user never
// returns: it iterates owner tenants (listAllTenants — a privileged cross-tenant
// lister) and, in each owner's RLS context, tears down every demo past
// expires_at. It is wired as a pg-boss cron in src/jobs/scheduler.ts.
//
// ACYCLIC BY CONSTRUCTION: this module imports ONLY persistence/ (+ domain type
// + logger). It never imports jobs/ or the sibling provision.ts, so the
// scheduler → teardown edge (jobs → factory, allowed) forms no cycle back into
// jobs. provision.ts's operation-manifest claim is imported straight from
// observability/operations, never via scheduler.

import type { TenantId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import {
  type FactoryDemoId,
  type FactoryDemoRecord,
  getDemo,
  listExpiredActiveDemos,
  markDemoStatus,
} from '../../persistence/factory-demos.js';
import { TenantNotFoundError, transitionStatus } from '../../persistence/tenant-lifecycle.js';
import { disableModule } from '../../persistence/tenant-module-enablement.js';
import { listAllTenants } from '../../persistence/tenants.js';

// Tear down a single demo. Idempotent: a re-run on an already-torn-down demo is
// a no-op. RLS requires the OWNER context, so the owner tenant is explicit (the
// reaper already holds it; a direct caller passes the demo's owner).
export async function teardownDemo(
  ownerTenantId: TenantId,
  demoId: FactoryDemoId,
  actor = 'system:factory-demo-reaper',
): Promise<FactoryDemoRecord | null> {
  const demo = await getDemo(ownerTenantId, demoId);
  if (!demo) {
    logger.warn({ ownerTenantId, demoId }, 'teardownDemo: demo not found; nothing to tear down');
    return null;
  }
  if (demo.status === 'torn_down') {
    return demo; // idempotent
  }

  if (demo.demoTenantRef !== null) {
    // 1. Disable the module for the disposable tenant (module enablement +
    //    audit persist under the archived tenant). Idempotent upsert.
    await disableModule(demo.demoTenantRef, {
      pluginId: demo.pluginId,
      actor: `factory-demo:${ownerTenantId}`,
    });
    // 2. Archive (dispose) the demo tenant — terminal, audited, idempotent (a
    //    self-transition is a no-op). A demo tenant already deleted out from
    //    under us (e.g. a test's privileged cleanup) is treated as disposed.
    try {
      await transitionStatus(demo.demoTenantRef, 'archived', {
        actor,
        reason: `demo torn down (submission ${demo.submissionId})`,
      });
    } catch (err) {
      if (err instanceof TenantNotFoundError) {
        logger.info(
          { ownerTenantId, demoId, demoTenantRef: demo.demoTenantRef },
          'teardownDemo: demo tenant already gone; treating as disposed',
        );
      } else {
        throw err;
      }
    }
  }

  // 3. Mark the demo row torn_down (audited, atomic).
  const tornDown = await markDemoStatus(ownerTenantId, demoId, 'torn_down', actor);
  logger.info(
    { ownerTenantId, demoId, demoTenantRef: demo.demoTenantRef },
    'teardownDemo: demo torn down',
  );
  return tornDown;
}

export interface ReapReport {
  readonly ownersScanned: number;
  readonly tornDown: number;
  readonly failed: number;
}

// Tear down every demo past its TTL across all owners. Guarantees no demo
// outlives expires_at. A per-demo failure is logged and counted, never fatal to
// the sweep (no silent failure; one bad demo cannot strand the rest).
export async function reapExpiredDemos(
  now: Date = new Date(),
  actor = 'system:factory-demo-reaper',
): Promise<ReapReport> {
  const owners = await listAllTenants();
  let tornDown = 0;
  let failed = 0;
  for (const owner of owners) {
    let expired: readonly FactoryDemoRecord[];
    try {
      expired = await listExpiredActiveDemos(owner.id, now);
    } catch (err) {
      failed += 1;
      logger.error(
        { ownerTenantId: owner.id, err: err instanceof Error ? err.message : String(err) },
        'reapExpiredDemos: failed to list expired demos for owner',
      );
      continue;
    }
    for (const demo of expired) {
      try {
        await teardownDemo(owner.id, demo.id, actor);
        tornDown += 1;
      } catch (err) {
        failed += 1;
        logger.error(
          {
            ownerTenantId: owner.id,
            demoId: demo.id,
            err: err instanceof Error ? err.message : String(err),
          },
          'reapExpiredDemos: failed to tear down expired demo',
        );
      }
    }
  }
  if (tornDown > 0 || failed > 0) {
    logger.info(
      { ownersScanned: owners.length, tornDown, failed },
      'reapExpiredDemos: sweep complete',
    );
  }
  return { ownersScanned: owners.length, tornDown, failed };
}
