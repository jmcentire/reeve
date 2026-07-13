// Role catalog. Declarative metadata about each agent role that
// surfaces its three axes:
//
//   - **tools**:       read-side / safe-side. Agent calls the tool, gets a
//                      lookup result. No hypervisor gate. No write.
//   - **actions**:     write-side. Codified business-rule paths that the
//                      agent proposes and the hypervisor gates. The
//                      handler registered in jobs/outbound-action.ts is
//                      the single execution path; the agent never
//                      constructs side effects directly.
//   - **constraints**: categorical operator policy. Signet rules,
//                      tenant policy rules, role-permission rules, DB
//                      constraints. Forbid-by-default; the agent can't
//                      override.
//
// The catalog is metadata only — actual registration of handlers,
// review-classes, and policy rules happens elsewhere (jobs/,
// hypervisor/, signet/) at module load time. This module does not
// import from any of those because the dependency rules in CLAUDE.md
// keep domain/ pure of vendor and job dependencies. Each role file
// declares its catalog entry with `registerRole({...})` so adding a
// role is one declaration plus the underlying registrations.
//
// What the catalog enables:
//   - operator-visible documentation: "what does the Scheduler do?
//     what can it NOT do?"
//   - introspection in tests: "every action a role declares should
//     have a handler registered"
//   - future plugin SDK: a plugin's manifest declares the same shape;
//     the runtime checks declared actions against registered handlers
//     before activating the plugin (task #55)

import type { ActionCategory } from './operator-authority.js';
import type { AgentDirectability, AgentPrivilegeClass } from './privilege-context.js';

// The four severity classes from architecture.md, redeclared here so
// domain/ doesn't depend on hypervisor/. Stays in lockstep with
// src/hypervisor/review-classes.ts; mismatch is a type error caught
// where the two are wired together.
export type CatalogReviewClass = 'routine' | 'standard' | 'sensitive' | 'restricted';

// Where the constraint is enforced. Each value maps to a layer in the
// architecture document:
//   - 'db'             — Postgres CHECK / UNIQUE / EXCLUDE / RLS
//   - 'signet'         — per-tenant Signet policy
//   - 'tenant_policy'  — operator-configurable rule via set_tenant_policy
//   - 'role_permission' — what a given OperatorRole can do (operator-authority.ts)
//   - 'phase'          — Phase 1/2/3 hypervisor gate
export type ConstraintEnforcement = 'db' | 'signet' | 'tenant_policy' | 'role_permission' | 'phase';

// Lightweight tool descriptor — name, description, and the JSON
// schema describing the input. Mirrors the AgentTool shape from
// agents/runtime.ts but redeclared here to keep domain pure. The
// catalog stores the description and schema as opaque blobs;
// agents/ converts these into the runtime AgentTool used by the
// transport. Keeping them parallel costs almost nothing and avoids
// a circular import.
export interface CatalogToolSpec {
  readonly kind: 'read';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface CatalogActionHookSpec {
  readonly phase: 'pre' | 'progress' | 'post';
  readonly expectedDurationMs?: number;
  readonly description: string;
}

// Dispatch mechanism: where this action's side effect actually
// happens once the operator approves.
//   - 'shipper'   — registered in jobs/outbound-action.ts; the
//                   periodic shipper picks the action up and runs
//                   the handler. Customer-facing emails, SMS,
//                   bookings, supplier-pickup proposals.
//   - 'on_decide' — applied immediately at decide-time from the
//                   review-queue route. Internal state mutations
//                   that don't need a vendor call: tenant policies,
//                   pricing-model activation.
export type ActionDispatch = 'shipper' | 'on_decide';

export interface CatalogActionSpec {
  readonly kind: 'action';
  // The action_type string used everywhere — actions table, hypervisor
  // classifier, outbound-action.ts handler registry.
  readonly type: string;
  // Baseline review class. Per-payload escalation rules
  // (large quotes → sensitive, etc.) layer on top in
  // hypervisor/classifier.ts.
  readonly reviewClass: CatalogReviewClass;
  // Category drives role-scoped UI visibility. Mirrors the value
  // returned by domain/operator-authority.ts:actionCategoryFor for
  // the same action type — used here for documentation, asserted in
  // unit tests for parity.
  readonly category: ActionCategory;
  // Where the side effect runs. Determines which registry the
  // catalog parity test consults to verify the action is wired up.
  readonly dispatch: ActionDispatch;
  // Optional operator-facing hook declarations. Hooks are status and
  // rationale surfaces around an action, not enforcement. Enforcement
  // remains in role gates, Signet, tenant policy, hypervisor, and DB.
  readonly hooks?: readonly CatalogActionHookSpec[];
  // The agent-facing tool spec the LLM sees. Same shape as
  // CatalogToolSpec; the difference between a read tool and an
  // action tool is whether the proposal goes through the hypervisor.
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface CatalogConstraintSpec {
  readonly description: string;
  readonly enforcement: ConstraintEnforcement;
  // Optional pointer at the rule key for tenant_policy / signet:
  // 'no_sundays', 'pricing_min_amount', etc.
  readonly key?: string;
}

// The set of role identifiers reeve knows about. Adding a new role
// extends this union; the role file's registerRole call must use one
// of these values.
export type RoleId =
  | 'onboarder'
  | 'operator-facing'
  | 'receptionist'
  | 'scheduler'
  | 'logistics'
  | 'pricing'
  | 'collections'
  | 'summarizer'
  | 'business-analyst'
  // Front half of the software-factory pipeline: refines a submission's PRD
  // through conversation, then proposes an architecture the operator agrees to
  // (see src/agents/factory-analyst.ts). Cannot mark a submission comprehensive
  // — the deterministic gate remains the sole authority.
  | 'factory-analyst';

export interface RoleDefinition {
  readonly id: RoleId;
  readonly privilegeClass: AgentPrivilegeClass;
  readonly directability: AgentDirectability;
  // Operator-readable. Surfaced in "what can this role do?" UI views.
  readonly description: string;
  // Path (URL form, NodeNext-style) to the role's prompt. Optional —
  // some roles (operator chat) compose their prompt at runtime; some
  // (summarizer) have no LLM prompt at all.
  readonly promptPath?: string;
  readonly tools: readonly CatalogToolSpec[];
  readonly actions: readonly CatalogActionSpec[];
  readonly constraints: readonly CatalogConstraintSpec[];
}

// Process-wide registry. Module-load registration; no runtime mutation
// after bootstrap.
const roles = new Map<RoleId, RoleDefinition>();

export function registerRole(def: RoleDefinition): void {
  if (roles.has(def.id)) {
    // Re-registering the same role is a programmer error (typically
    // two role files with the same id). Throw rather than silently
    // overwrite.
    throw new Error(`role-catalog: role '${def.id}' already registered`);
  }
  roles.set(def.id, def);
}

// Exported for tests that want to reset registry state between runs.
// Production code never calls this.
export function __test_clearRoleCatalog(): void {
  roles.clear();
}

export function listRoles(): readonly RoleDefinition[] {
  return [...roles.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getRole(id: RoleId): RoleDefinition | undefined {
  return roles.get(id);
}

// Returns every action type any registered role declares. Used by
// integration tests to assert every declared action has a handler in
// the outbound shipper's registry.
export function listDeclaredActionTypes(): readonly string[] {
  const out = new Set<string>();
  for (const role of roles.values()) {
    for (const action of role.actions) {
      out.add(action.type);
    }
  }
  return [...out].sort();
}

// Looks up which role declares a given action type. Useful for the
// review-queue UI ("this action came from the Scheduler") and for
// debug introspection. Returns null when no registered role
// declares the action — shouldn't happen for first-party action
// types but is forward-compat for plugin-contributed types that
// haven't fully wired into the catalog yet.
export function findRoleForAction(actionType: string): RoleDefinition | null {
  for (const role of roles.values()) {
    if (role.actions.some((a) => a.type === actionType)) return role;
  }
  return null;
}

// ── Standalone action catalog (Phase 4, defineAction) ────────────────────
//
// The role-keyed catalog above associates each action with a role via
// registerRole({ actions: [...] }). That is the right shape for the seven
// first-party roles, whose action inventory is fixed at their module load.
// A feature added through the defineAction() factory (jobs/define-action.ts)
// is not necessarily tied to one of those closed RoleId roles, and roles are
// immutable after registration — so a factory-built action registers its
// catalog metadata HERE instead.
//
// This registry is the parity anchor for defined actions, symmetric with the
// role-scoped one: because defineAction writes the SAME reviewClass/category
// into both the enforcement overlays (hypervisor/domain) and this catalog
// entry from a single spec, the two can never drift. Kept separate from the
// `roles` map so the test-reset hook can clear factory state (vitest
// isolate:false shares module state across files) without touching the
// first-party role registrations.
const catalogActions = new Map<string, CatalogActionSpec>();

// Register a factory-built (defineAction) action's catalog metadata. Throws
// on a duplicate action type — a second definition of the same type is a
// programmer error (capability-shadowing), consistent with the low-level
// registries' collision guards. defineAction() pre-checks hasCatalogAction so
// the common re-definition case fails before any registry side effect; this
// guard is the backstop that keeps a partial fan-out from silently
// overwriting.
export function registerCatalogAction(spec: CatalogActionSpec): void {
  if (catalogActions.has(spec.type)) {
    throw new Error(`role-catalog: action '${spec.type}' already registered in the action catalog`);
  }
  catalogActions.set(spec.type, spec);
}

// Whether a factory-built action of this type is already in the standalone
// catalog. Consumed by defineAction()'s pre-flight collision check.
export function hasCatalogAction(actionType: string): boolean {
  return catalogActions.has(actionType);
}

export function getCatalogAction(actionType: string): CatalogActionSpec | undefined {
  return catalogActions.get(actionType);
}

// Every factory-registered action, sorted by type for deterministic
// iteration. Used by the defineAction parity test to assert each defined
// action's catalog reviewClass/category matches what the enforcement
// registries resolve.
export function listCatalogActions(): readonly CatalogActionSpec[] {
  return [...catalogActions.values()].sort((a, b) => a.type.localeCompare(b.type));
}

// Exported for tests that want to reset factory-registered actions. Clears
// ONLY the standalone catalog; the first-party role registrations are held in
// the separate `roles` map and survive.
export function __test_clearCatalogActions(): void {
  catalogActions.clear();
}
