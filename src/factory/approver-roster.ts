// Tenant-module approver roster for the Phase-4 merge gate (plan 06 Phase 4;
// founder direction 2026-07-01 decision 28affc60f6e2 — "the user who submitted
// the request approves").
//
// THE BRIDGE. The SoD spine (src/factory/identity.ts + ops/factory/humans.json)
// is git-identity based and its positive allowlist enrolls only the reeve-CORE
// humans (Jeremy). A FACTORY-produced TENANT module is approved by the tenant's
// own operator — a real human who authenticated via magic link. So for a
// tenant-module approval the enrolled-human roster is built PER TENANT: the
// tenant's active operators are the enrolled humans, combined with the COMMITTED
// agent denylist + builtin agent denylist from humans.json.
//
// DENY-WINS is preserved: resolveEnrolledHuman checks the agent denylists FIRST,
// so an operator whose email matches an agent pattern (claude*/codex*/*bot/…)
// can NEVER approve, even though it is on the per-tenant allowlist. This keeps
// identity.ts as the enforcement and decideMerge as the gate; the roster just
// changes WHO counts as an enrolled human for a tenant-module (vs. reeve-core)
// merge, exactly as the founder specified.
//
// Module boundary: factory/ may import persistence/ (listActiveOperatorsForTenant)
// and its own siblings (identity). The pure `composeTenantRoster` is separated
// from the impure `buildTenantApproverRoster` edge so the DENY-wins property is
// unit-testable without a DB or the roster file.

import type { TenantId } from '../domain/types.js';
import { listActiveOperatorsForTenant } from '../persistence/operators.js';
import { type HumanRoster, loadHumanRoster } from './identity.js';

// The minimal operator shape the roster needs (id / displayName / email).
export interface RosterOperator {
  readonly id: string;
  readonly displayName: string;
  readonly email: string;
}

// The committed agent denylists (from ops/factory/humans.json) — the ONLY part
// of the committed roster a tenant-module merge reuses; the positive allowlist
// is replaced by the tenant's operators.
export interface AgentDenylists {
  readonly denylist: readonly string[];
  readonly builtinAgentDenylist: readonly string[];
}

// PURE. Compose the per-tenant roster: operators become the enrolled humans;
// the committed agent denylists carry over so DENY-wins still rejects an agent
// identity. Unit-testable with no I/O.
export function composeTenantRoster(
  operators: readonly RosterOperator[],
  agentDenylists: AgentDenylists,
): HumanRoster {
  return {
    humans: operators.map((op) => ({
      id: op.id,
      displayName: op.displayName,
      emails: [op.email],
    })),
    denylist: agentDenylists.denylist,
    builtinAgentDenylist: agentDenylists.builtinAgentDenylist,
  };
}

// Impure edge: load the tenant's active operators (DB) + the committed agent
// denylists (file) and compose them. The roster this returns is what
// recordSubmitterApproval and executePromotion feed to identity.ts / decideMerge.
export async function buildTenantApproverRoster(tenantId: TenantId): Promise<HumanRoster> {
  const operators = await listActiveOperatorsForTenant(tenantId);
  const committed = loadHumanRoster();
  return composeTenantRoster(
    operators.map((op) => ({ id: op.id, displayName: op.displayName, email: op.email })),
    { denylist: committed.denylist, builtinAgentDenylist: committed.builtinAgentDenylist },
  );
}
