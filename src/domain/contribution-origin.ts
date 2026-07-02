// Contribution-origin registry (factory plan Phase 5 / gap 7).
//
// Records, for each registry contribution, WHERE it came from: 'first-party'
// (everything registered at module load + via defineAction) or a plugin id
// ('namespace.name'). This is the substrate the per-tenant module scoping
// stands on: a first-party contribution is ALL-TENANT (unchanged behavior); a
// plugin contribution applies ONLY for tenants that have ENABLED that plugin
// (src/plugins/tenant-scope.ts joins this map to tenant_module_enablement).
//
// WHY A PURE LEAF IN domain/: the origin fact is cross-cutting — the
// contribution registries live in hypervisor/ (review-classes, policies,
// classifier) and jobs/ (outbound-action handlers), and the scoping is
// consumed in jobs/, persistence/, and web/. Placing the registry here (a
// pure, dependency-free module over pure types) lets EVERY layer read it with
// no module-boundary violation — everyone may import domain/. It mirrors the
// existing mutable overlay pattern already living in domain/ (the
// actionCategoryOverlay in operator-authority.ts).
//
// BEHAVIOR-PRESERVING BY CONSTRUCTION: an UNRECORDED key resolves to
// FIRST_PARTY_ORIGIN (all-tenant). So with today's state — no plugin has
// tagged anything — every lookup is first-party and nothing is ever gated.
// Only the plugin loader records a non-first-party origin, and it does so for
// exactly the contributions it registers.

// The reserved sentinel for a first-party (core / defineAction) contribution.
// A real plugin id is 'namespace.name' (PLUGIN_ID_RE in plugins/manifest.ts
// REQUIRES a dot), so this hyphenated, dot-less literal can never collide with
// a plugin id.
export const FIRST_PARTY_ORIGIN = 'first-party';

// A contribution's origin: the FIRST_PARTY_ORIGIN sentinel, or a plugin id.
export type ContributionOrigin = string;

// The registries an origin can be recorded against — one per contribution
// primitive, so each registry's __test_clear resets exactly its own surface.
// A proposable ACTION TYPE is contributed as a pair (a review-class + a
// handler), so its origin lands in both 'review-class' and 'action-handler';
// actionTypeOrigin() below combines them (fail-closed: a plugin origin in
// EITHER wins). 'policy-rule' and 'escalation-rule' are recorded so the
// deferred scoping sites (policy check, classifier escalation) are a trivial
// follow-up.
export type ContributionSurface =
  | 'review-class'
  | 'action-handler'
  | 'policy-rule'
  | 'escalation-rule';

// Thrown when a (surface, key) is recorded with an origin that CONFLICTS with
// an already-recorded one. This cannot happen in normal operation — a plugin
// registers an action type's review-class and handler under the same manifest
// id, and a first-party type is registered first-party from every site — so a
// conflict signals a genuine bug (two owners for one contribution) and must
// fail loudly rather than silently pick one.
export class ContributionOriginConflictError extends Error {
  constructor(
    readonly surface: ContributionSurface,
    readonly key: string,
    readonly existing: ContributionOrigin,
    readonly incoming: ContributionOrigin,
  ) {
    super(
      `contribution-origin: ${surface} '${key}' already recorded as origin ` +
        `'${existing}'; refusing to re-record as '${incoming}'`,
    );
    this.name = 'ContributionOriginConflictError';
  }
}

// surface → (contribution key → origin). Nested so a per-surface reset is
// cheap and a key can carry the same string in two surfaces (an action type
// vs a policy key) without collision.
const origins = new Map<ContributionSurface, Map<ContributionOrigin, ContributionOrigin>>();

function surfaceMap(surface: ContributionSurface): Map<string, ContributionOrigin> {
  let m = origins.get(surface);
  if (m === undefined) {
    m = new Map<string, ContributionOrigin>();
    origins.set(surface, m);
  }
  return m;
}

// Record a contribution's origin. Idempotent when the origin MATCHES an
// existing record (a plugin action type is recorded from both its review-class
// and its handler registration; the same first-party type is recorded from
// several sites) — so re-recording the identical origin is a no-op. Throws
// ContributionOriginConflictError on a genuine conflict (a different origin for
// the same key).
export function recordContributionOrigin(
  surface: ContributionSurface,
  key: string,
  origin: ContributionOrigin = FIRST_PARTY_ORIGIN,
): void {
  const m = surfaceMap(surface);
  const existing = m.get(key);
  if (existing !== undefined && existing !== origin) {
    throw new ContributionOriginConflictError(surface, key, existing, origin);
  }
  m.set(key, origin);
}

// The recorded origin for a contribution, or FIRST_PARTY_ORIGIN when nothing
// recorded it. The default is what makes the scoping behavior-preserving: an
// untagged contribution is treated as first-party = all-tenant.
export function contributionOriginFor(
  surface: ContributionSurface,
  key: string,
): ContributionOrigin {
  return origins.get(surface)?.get(key) ?? FIRST_PARTY_ORIGIN;
}

export function isFirstPartyOrigin(origin: ContributionOrigin): boolean {
  return origin === FIRST_PARTY_ORIGIN;
}

// The origin of a proposable ACTION TYPE, combining the two surfaces a plugin
// contributes it under (its review-class and its handler). FAIL-CLOSED: if
// EITHER surface records a plugin origin, the action type is that plugin's (so
// a half-tagged plugin type is still gated, never mistaken for first-party).
// Both surfaces are first-party ⇒ first-party. The handler surface is the
// dispatch authority, so it wins if — impossibly, absent a bug — the two
// disagree on WHICH plugin.
export function actionTypeOrigin(actionType: string): ContributionOrigin {
  const handler = contributionOriginFor('action-handler', actionType);
  if (!isFirstPartyOrigin(handler)) return handler;
  return contributionOriginFor('review-class', actionType);
}

// The pure scoping decision: does a contribution with this origin APPLY for a
// tenant whose enabled-plugin set is `enabledPluginIds`?
//   - first-party  ⇒ ALWAYS applies (all-tenant; preserves current behavior);
//   - plugin id     ⇒ applies ONLY IF that plugin is in the enabled set
//                     (fail-closed: a plugin absent from the set — no
//                     enablement row, or a disabled one — does NOT apply).
export function contributionAppliesForEnabledSet(
  origin: ContributionOrigin,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  if (isFirstPartyOrigin(origin)) return true;
  return enabledPluginIds.has(origin);
}

// Convenience over the combined action-type origin: does this action type
// apply for a tenant with the given enabled-plugin set? Used by the
// review-queue visibility filter (which prefetches the set once per list).
export function actionTypeAppliesForEnabledSet(
  actionType: string,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  return contributionAppliesForEnabledSet(actionTypeOrigin(actionType), enabledPluginIds);
}

// Test-only: drop recorded origins. With no argument, clears every surface;
// with a surface, clears only that one — mirroring the per-registry
// __test_clear* hooks so a registry reset and its origin reset stay in step.
export function __test_clearContributionOrigins(surface?: ContributionSurface): void {
  if (surface === undefined) {
    origins.clear();
    return;
  }
  origins.get(surface)?.clear();
}
