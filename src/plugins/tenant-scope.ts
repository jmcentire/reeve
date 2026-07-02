// Per-tenant contribution scoping (factory plan Phase 5 / gap 7) — the
// resolution layer that joins a contribution's ORIGIN
// (domain/contribution-origin.ts) to a tenant's ENABLED modules
// (persistence/tenant-module-enablement.ts) to decide whether the contribution
// applies for that tenant.
//
// THE RULE (behavior-preserving):
//   - a first-party contribution ALWAYS applies (all-tenant — unchanged);
//   - a plugin contribution applies ONLY IF the tenant has that plugin
//     ENABLED. No enablement row (or a disabled one) ⇒ does NOT apply
//     (fail-closed for plugins).
//
// This module (plugins/) sits above domain/ and persistence/ and may import
// both; the low layers never import it (persistence uses the pure predicate in
// domain/contribution-origin.ts directly). The DB-backed helpers here are the
// entry point for the higher layers (jobs/ handler dispatch, web/ review-queue
// item endpoints) that hold a tenant id and can await a lookup.
//
// SHORT-CIRCUIT (the behavior-preservation guarantee at the call sites): a
// first-party action type resolves WITHOUT touching the database — an
// in-memory origin lookup returns immediately. So every path that only ever
// sees first-party contributions (today's entire fleet) does exactly what it
// did before, with zero added queries.

import {
  actionTypeAppliesForEnabledSet,
  actionTypeOrigin,
  isFirstPartyOrigin,
} from '../domain/contribution-origin.js';
import type { TenantId } from '../domain/types.js';
import { isModuleEnabled, listEnabledModules } from '../persistence/tenant-module-enablement.js';

// Does this action type apply for this tenant? First-party ⇒ true with NO DB
// read (short-circuit). Plugin ⇒ true only if the tenant has that plugin
// enabled. Used at the handler-dispatch gate and the review-queue item
// endpoints.
export async function actionTypeAppliesForTenant(
  tenantId: TenantId,
  actionType: string,
): Promise<boolean> {
  const origin = actionTypeOrigin(actionType);
  if (isFirstPartyOrigin(origin)) return true; // all-tenant; no DB read
  return isModuleEnabled(tenantId, origin);
}

// The set of plugin ids a tenant has enabled. Prefetched once by a batch
// visibility filter (persistence/actions.ts listPendingActionsForRole passes
// its own set through actionTypeAppliesForEnabledSet to avoid a per-row query);
// exposed here for higher-layer callers that want the same set.
export async function loadEnabledModuleSet(tenantId: TenantId): Promise<ReadonlySet<string>> {
  return new Set(await listEnabledModules(tenantId));
}

// Re-export the pure predicate so a higher-layer caller that prefetched the
// enabled set (via loadEnabledModuleSet) can filter synchronously with the
// SAME logic the DB-backed path uses — one source of truth for the decision.
export { actionTypeAppliesForEnabledSet };
