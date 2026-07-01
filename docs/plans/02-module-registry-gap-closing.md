# Module-Registry Gap-Closing (Keystone)

> Status: PLAN — bounded isolated implementation track for Claude. Codex coordinates; Jeremy directs/accepts. Do not self-merge or self-select slices.

## Objective

The module registry that `CLAUDE.md`'s "When Adding an Agent Role" section frames as *future* has **largely landed** (kindex `687a21071349`). The core registration primitives all exist:

- `registerActionHandler` — `src/jobs/outbound-action.ts:707` (the outbound `switch` is gone; `actionHandlers` Map at `:705`)
- `registerPolicyRule` — `src/hypervisor/policies.ts:176` (the `applyRule` switch is gone; `policyRules` Map at `:174`)
- `registerRole` + `RoleDefinition` — `src/domain/role-catalog.ts:153` (full 7-role catalog with parity test)
- `registerActionTypeReviewClass` — `src/hypervisor/review-classes.ts:128` (overlay Map at `:126`)
- `registerPolicySchema` — `src/hypervisor/policy-schema.ts:68`
- `registerProjection` / `registerInboundClassifier` / `registerComplianceComponent`
- plugin subsystem `src/plugins/manifest.ts → loader.ts → bootstrap.ts` with a real first-party plugin (`plugins/reeve-tcpa/manifest.json`)

This track is **gap-closing, not greenfield**. It closes seven concrete gaps so that (a) a factory-built first-party feature touches **zero** core files, (b) plugin contributions are namespaced, collision-guarded, correctly categorized/authorized, and schema-registered, and (c) per-tenant enable/disable becomes possible. The per-tenant scoping gap (gap 7) is the **same unbuilt isolation boundary** as the per-tenant shard/key topology decision (`c7e598d3e007`), seen from the registry side; the two must be co-designed.

This plan **absorbs DeepSec SEQ11 (hypervisor fail-open / review-class) and SEQ12 (plugin manifest / tier / handler-traversal governance)** as its security spec (kindex `48744fb90feb`, `cc0d60cac354`, `9df1f34e8c1c`, `5db51833fa48`).

## Current State (file:line evidence)

### Gap 1 — first-party action types still force core edits
- `src/hypervisor/review-classes.ts:24-72` — `ActionType` is a closed union; `:76-112` — `DEFAULT_REVIEW_CLASS: Record<ActionType, ReviewClass>` is exhaustive, so adding a first-party action type is a compile error until both are edited.
- `defaultReviewClassFor` (`:141-148`) already does the right runtime thing: `DEFAULT_REVIEW_CLASS` → `reviewClassOverlay` (`:126`) → `UNKNOWN_ACTION_REVIEW_CLASS='sensitive'` (`:117`, fail-safe).
- Parity test couples the two worlds: `tests/integration/role-catalog.test.ts:66-90` asserts catalog `reviewClass === defaultReviewClassFor(type)` and catalog `category === actionCategoryFor(type)`.

### Gap 2 — classifier payload-escalation is a hardcoded array
- `src/hypervisor/classifier.ts:32-35` — `const rules = [largeQuoteRule, refundLargerThanZeroRule]`. No `registerEscalationRule`; plugins cannot contribute escalation. `classifyAction` (`:27`) is the single chokepoint, called from 9+ sites (`src/agents/{receptionist,operator,pricing-bootstrap,receptionist-via-apprentice}.ts`, `src/jobs/{outbound-action,sync-booking-to-fsm}.ts`).
- SEQ11 fail-open (`cc0d60cac354`): `largeQuoteRule` (`:84-91`) and `refundLargerThanZeroRule` (`:97-104`) use `readNumber` (`:106-109`, `typeof number` only) → a **present-but-non-numeric** `amountCents` (e.g. JSON string `"7000"`) is treated as absent and is NOT escalated. The `policies.ts:216-217` comment claiming the classifier already escalates malformed quotes is **false**.

### Gap 3 — `actionCategoryFor` is closed + fails OPEN (authorization-isolation bug)
- `src/domain/operator-authority.ts:26-42` — `FINANCIAL/POLICY/DATA_ACCESS/RESTRICTED_OP_ACTION_TYPES` are closed `ReadonlySet`s.
- `:48-54` — `actionCategoryFor` returns `'work'` (the **most permissive** category) for any unrecognized type. There is **no** `registerActionCategory`. Therefore every plugin-contributed action type — regardless of its (possibly `restricted`) review class — falls to `'work'`.
- Consumers that turn this into an authorization decision: `:158-169` `canViewActionForRole`, `:171-182` `canDecideOnAction`, `:126-138` `actionCategoriesVisibleToRole`, and `src/persistence/actions.ts:330-346` `listPendingActionsForRole`. Net effect (DeepSec `5db51833fa48`, MEDIUM): an **apprentice can view and approve a plugin's money-moving / destructive action** in the review queue. This is **asymmetric** with the hypervisor, which fails SAFE (`UNKNOWN_ACTION_REVIEW_CLASS='sensitive'`).

### Gap 4 — low-level registries have NO duplicate/namespace guard (capability-shadowing)
- `registerActionTypeReviewClass` (`review-classes.ts:128`), `registerPolicyRule` (`policies.ts:176`), `registerActionHandler` (`outbound-action.ts:707`), `registerPolicySchema` (`policy-schema.ts:68`) all do a bare `map.set(...)` — a later-loaded plugin **silently overwrites** the `issue_refund` / `send_email_reply` handler or review-class = capability-shadowing. Action-type strings are not namespaced.
- Precedent for the fix already exists: `src/plugins/projections/registry.ts:54` and `src/agents/inbound-classifier-registry.ts:38` both **throw** on duplicate; `registerRole` (`role-catalog.ts:153-161`) throws too. The four low-level registries are the outliers.

### Gap 5 — loader omits schema + category registration
- `src/plugins/loader.ts:111-121` registers a plugin action type's review-class + handler but **never** registers an `operator-authority` category (→ gap 3, mis-authorized) — there is no category to register against yet.
- `:123-129` registers a plugin policy **rule** but **never** calls `registerPolicySchema`. Result: at enforcement (`policies.ts:122`, `:131`) `isKnownPolicyKey` (keyed on the **schema** registry, `policy-schema.ts:86`) returns false → the enabled plugin policy is treated `POLICY_UNAVAILABLE` and the action is **held fail-closed forever** (`outbound-action.ts:537-575`). The plugin policy silently never applies.
- SEQ11 registry split (`cc0d60cac354`): `isKnownPolicyKey` is keyed on `policy-schema.ts` while `applyRule` is keyed on the separate `policies.ts` rule registry. A plugin that registers a **schema without a rule** yields a `known`, schema-valid, ENABLED policy that **no-ops** at enforcement (`applyRule` returns null) — re-introducing the exact fail-open F-013 was built to prevent.

### Gap 6 — `RoleId` + `ToolGateName` are closed unions
- `src/domain/role-catalog.ts:123-132` — `RoleId` is a closed 9-value union; `registerRole` only accepts those ids. `ManifestContributions` (`manifest.ts:34-49`) has no role-contribution shape.
- `src/agents/role-gating.ts:35-42` — `ToolGateName` is a closed 7-value union consumed by an exhaustive switch (`:71-93`); a plugin cannot contribute a new gate.

### Gap 7 — registries are process-global (no per-tenant scoping) = the keystone
- `bootstrapFirstPartyPlugins` (`src/plugins/bootstrap.ts:35-54`) loads plugins **process-wide**; every plugin is active for **all tenants fleet-wide**. The loader docstring (`loader.ts:22-23`) explicitly defers "per-tenant install lifecycle."
- All resolution functions are tenant-blind: `defaultReviewClassFor(type)`, `actionHandlers.get(type)`, `policyRules.get(key)`, `actionCategoryFor(type)`. There is **no** `plugin_installs` table (grep across `db/`, `src/` returns nothing).
- This is the **same boundary** as the topology decision (`c7e598d3e007`): "application code knows only the connection string / key for THIS tenant; shard topology is a deployment concern." Registry resolution must likewise become "the enabled modules for THIS tenant," and the per-tenant registry handle should be the **same** `TenantScope` object that carries the shard connection string / key handle.

### SEQ12 plugin governance (latent, absorbed here)
- `src/plugins/manifest.ts:24-26` claims tier auto-promotion (payment→T2, message-body→T1) is "enforced in validateManifest below" — `validateManifest` (`:130-193`) **never** inspects contributions to promote tier; `:88` `verifiedId` T2 gate is unimplemented; the `reeve.` namespace is "reserved" but the id regex (`:137`) lets anyone claim it.
- `src/plugins/loader.ts:185-213` `resolveHandler` does `pathToFileURL(resolvePath(pluginDir, modulePath))` + dynamic `import()`; an absolute path or `../` in a manifest `handler` escapes the plugin dir → arbitrary `.js` import. Gated today (first-party only) but breaks dir-containment for marketplace review.

## Phased Plan

Ordering principle: **highest-severity + lowest-blast-radius first** (mirrors the DeepSec backlog "defensible fix order w/ Codex-overlap safety"). P0–P3 are SAFE (touch no live-Codex files). P4 reconciles types. P5 is a decision gate. P6 (per-tenant) is the largest surface change and is co-designed with the topology track.

---

### Phase 0 — Collision + namespace guards on the low-level registries
**Why first:** cheapest change, highest safety payoff, and it is a prerequisite for safely loading any second contribution (gaps 4 + part of 5/SEQ12). Converts silent capability-shadowing into a loud startup failure.

**Files:**
- `src/hypervisor/review-classes.ts` — `registerActionTypeReviewClass` (`:128`): throw on duplicate key (mirror `projections/registry.ts:54`). Keep `__test_clearReviewClassOverlay`.
- `src/hypervisor/policies.ts` — `registerPolicyRule` (`:176`): throw on duplicate. First-party registrations (`:302-305`) must still pass (they register distinct keys once).
- `src/jobs/outbound-action.ts` — `registerActionHandler` (`:707`): throw on duplicate.
- `src/hypervisor/policy-schema.ts` — `registerPolicySchema` (`:68`): throw on duplicate.
- New: `src/plugins/namespace.ts` — `assertPluginNamespaced(pluginId, contributedString)` enforcing that plugin-contributed action-type strings and policy-rule keys are prefixed with the plugin id (`reeve.tcpa/...` or `acme.foo/...`). First-party core strings (`issue_refund`, `send_email_reply`, …) remain bare and reserved; a plugin attempting a bare/reserved string fails to load.
- `src/plugins/loader.ts` — call `assertPluginNamespaced` in the `actionTypes` (`:111-121`) and `policyRules` (`:123-129`) loops before any `register*`.

**Pre-work (risk control):** audit existing module-load registrations for accidental double-registration before flipping to throw — a stray double-import would now crash startup. The `__test_clear*` hooks already exist for test isolation.

**Exit criteria:**
- Every `register*` across the four low-level registries throws a typed error on duplicate; unit tests assert the throw.
- A plugin manifest contributing a bare/reserved or non-namespaced action-type or policy-key **fails to load** with a clear `PluginLoadError`; test added to `tests/unit/plugin-loader.test.ts`.
- Full first-party startup (`role-catalog.test.ts`, app boot) still green — no first-party double-registration.

---

### Phase 1 — Close the authorization-isolation fail-open (gap 3, SEQ11 authz half)
**Why second:** this is the genuine security bug (apprentice approving a plugin's restricted action). It is SAFE (touches `domain/` + `persistence/` only) and unblocks correct authorization for any plugin action loaded later.

**Files:**
- `src/domain/operator-authority.ts`
  - Add a category overlay Map + `registerActionCategory(actionType, category)` (mirrors the review-class overlay; throws on duplicate per Phase 0).
  - **Sequencing constraint (critical):** first-party `work` action types (`send_email_reply`, `send_appointment_confirmation`, `send_faq_reply`, `book_appointment`, `reschedule_appointment`, `cancel_appointment`, `propose_supply_pickup_run`, `send_payment_reminder`, `request_appointment`, `sync_booking_to_fsm`, `flag_for_human_review`) currently rely on the `'work'` fallback (`:53`). Before flipping the default, **explicitly register a category for every first-party action type** (including the work ones) so nothing depends on the permissive fallback.
  - Change the unknown-type default (`:48-54`) from `'work'` to a **fail-closed** category — a new `'unclassified'` (or reuse `'restricted_op'`) that is **not** in any role's `actionCategoriesVisibleToRole` set except `owner`/`read_only`, and is **not** decidable by apprentice/journeyman/bookkeeper. This makes `actionCategoryFor` fail SAFE, symmetric with the hypervisor.
- `src/plugins/loader.ts:111-121` — register the plugin action's category (from a new manifest field, see Phase 4 manifest extension) via `registerActionCategory`. Until the manifest carries an explicit category, a plugin action resolves to the fail-closed default (owner-only), which is the correct conservative posture.
- Verify consumers `src/persistence/actions.ts:330-346`, `operator-authority.ts:158-182` now treat an un-categorized plugin action as owner-only.

**Exit criteria:**
- Unit test: an un-registered/plugin action type is **not** viewable or decidable by `apprentice`, `journeyman`, or `bookkeeper`; only `owner` (and `read_only` for view) sees it.
- Property/regression test: every first-party action type resolves to its intended category from the registry (not the fallback); `role-catalog.test.ts:79-89` parity still green.
- DeepSec `5db51833fa48` finding marked remediated (category fail-closed + plugin category-registration overlay exist).

---

### Phase 2 — Loader schema/category registration + unify the policy known-key test (gap 5, SEQ11 split)
**Why third:** closes the "plugin policy held fail-closed forever" bug and the schema/rule split fail-open. Builds on Phase 0 guards and Phase 1 category overlay.

**Files:**
- `src/plugins/loader.ts:123-129` — for each `policyRules` contribution, also `registerPolicySchema(key, schema)`. Requires the manifest to carry the value schema (or a schema reference resolved like `handler`). Register **atomically**: if either the rule or the schema is missing, fail to load (no half-registered policy).
- `src/hypervisor/policy-schema.ts` / `src/hypervisor/policies.ts` — make `isKnownPolicyKey` (`policy-schema.ts:86`) require **both** a schema **and** a registered rule (or expose a combined `isEnforceablePolicyKey` consulted by `checkPolicies` at `policies.ts:122`). This closes the SEQ11 split: a schema-only key can no longer be a `known`, enabled, schema-valid policy that no-ops at `applyRule` (`policies.ts:185-188`).
- `src/plugins/manifest.ts:61-64` — extend `ManifestPolicyRuleContribution` with a `schema` reference; validate it in `parseContributions` (`:252-269`).

**Exit criteria:**
- Integration test (real Postgres): a plugin contributing an enabled policy rule + schema **actually rejects** a violating action at ship time (not held `POLICY_UNAVAILABLE`).
- Unit test: a manifest declaring a policy rule **without** a schema fails to load; a schema-without-rule key is treated as **not** enforceable (queue/fail-closed), with a distinct reason.
- `src/hypervisor/index.ts` surface updated; `tests/unit` policy-schema tests cover the combined known-key gate.

---

### Phase 3 — Escalation-rule registry + non-numeric hardening (gap 2, SEQ11 fail-open half)
**Why fourth:** the escalation chain is exactly where the SEQ11 non-numeric `amountCents` fail-open lives, so do both together.

**Files:**
- `src/hypervisor/classifier.ts`
  - Add `registerEscalationRule(rule)` + a process registry; `classifyAction` (`:27-54`) iterates first-party rules **then** registered rules (still monotonic-escalate-only, first-match-wins ordering preserved by rank comparison at `:40`). First-party `largeQuoteRule`/`refundLargerThanZeroRule` become registrations, not a literal array (`:32-35`).
  - Harden `readNumber` usage (`:84-104`): treat a **present-but-non-numeric** `amountCents` as **escalate-to-`sensitive`** (not absent). Add a `presentButUnparseable` helper so a stringified amount can no longer slip past the large-quote / refund gates.
- `src/hypervisor/policies.ts` — `pricingMinAmountRule` (`:218-236`) and `refundMaxAmountRule` (`:241-262`): treat a present-but-non-numeric `amountCents` as a **violation / queue**, not as absent. Correct the false comment at `:216-217`.
- `src/plugins/loader.ts` / `src/plugins/manifest.ts` — optional `escalationRules` contribution wired through `registerEscalationRule` (namespaced + collision-guarded per Phase 0). Lowest priority within this phase; can be deferred if no first-party need.

**Exit criteria:**
- Unit test: `send_quote`/`issue_refund` with `amountCents: "7000"` (string) escalates to `sensitive` and trips `pricing_min_amount` / `refund_max_amount` — the `cc0d60cac354` fail-open is closed.
- Unit test: a registered escalation rule participates in `classifyAction` and can only raise (never lower) the class.
- All 9+ `classifyAction` call sites unchanged in signature (escalation rules are registered, not passed).

---

### Phase 4 — `defineAction()` feature factory + union reconciliation (gap 1)
**Why fifth:** with categories (P1), schemas (P2), and escalation (P3) all registry-backed, a single registration entry point can now make a first-party feature touch zero core files.

**Files / design:**
- New: `src/domain/define-action.ts` (or `src/hypervisor/define-action.ts`) exporting `defineAction({ type, reviewClass, category, escalationRules?, dispatch, handler, toolSpec, ... })` that performs one atomic fan-out: `registerActionTypeReviewClass` + `registerActionCategory` + `registerActionHandler` (or on-decide path) + the role-catalog action entry. All collision-guarded (P0).
- Migrate first-party action types to self-register via their role modules (the same module-load pattern `registerRole` already uses), so adding a first-party feature is a new module + a `defineAction` call — **no edit** to `review-classes.ts`, `operator-authority.ts`, `outbound-action.ts`, or `classifier.ts`.
- Reconcile `DEFAULT_REVIEW_CLASS` (`review-classes.ts:76-112`) and the `ActionType` union (`:24-72`). **Recommended (pending Open Q1):** retain `ActionType` as a non-required branded literal type for first-party autocompletion, but stop using it as the key of an exhaustive `Record` — `defaultReviewClassFor` already resolves via overlay → fallback, so the Record is no longer load-bearing. The role-catalog parity test (`role-catalog.test.ts:66-90`) keeps both worlds honest.
- Demonstrate the exit criterion with a throwaway `defineAction`-built sample feature in a test that asserts **no diff** to the named core files.

**Exit criteria:**
- A factory-built first-party feature (action type + handler + category + review class) is added in a test fixture and touches **zero** of: `review-classes.ts`, `operator-authority.ts`, `classifier.ts`, `outbound-action.ts`, `policies.ts`.
- `role-catalog.test.ts` parity (reviewClass + category) remains green via the registry, not via hand-maintained Records.
- `CLAUDE.md` "When Adding an Agent Role" section updated to reflect the factory (per `687a21071349` action item).

---

### Phase 5 — Role / tool-gate union openness (gap 6) — decision-gated
**Why fifth/sixth:** opening `RoleId` weakens compile-time exhaustiveness in `operator-authority.ts` switches (`reviewQueueScopeFor` `:107-119`, `actionCategoriesVisibleToRole` `:126-138`), which would need `default` branches and reintroduce fail-open risk. This phase is **gated on Open Q3**.

**Files (only if Jeremy chooses to open):**
- `src/domain/role-catalog.ts:123-132` — make `RoleId` extensible (branded string + registered-role validation) and add a `roles` manifest-contribution shape to `ManifestContributions` (`manifest.ts:34-49`).
- `src/agents/role-gating.ts:35-42` — open `ToolGateName` with a registered-gate fallback that is **fail-closed** (an unknown gate denies, never `always_available`).
- Any `OperatorRole` switch gains a fail-closed `default`.

**Exit criteria (if pursued):** a standalone instance can register an additive role + tool gate without editing core unions; every role/gate switch fails closed on unknown. **Default recommendation: KEEP CLOSED for v0/v1** and revisit only when a standalone instance concretely needs a custom role — record the deferral.

---

### Phase 6 — Per-tenant scoping (gap 7) — the keystone / topology unification
**Why last:** largest blast radius (resolution-function signatures consumed in hot paths), introduces a migration, and must be co-designed with the per-tenant shard/key topology track (`c7e598d3e007`). The per-tenant registry boundary **is** the per-tenant shard boundary.

**Design (shard-agnostic core):**
- Introduce a `TenantScope` (or extend the existing per-tenant context used by `withTenant`) that the core receives as "everything about THIS tenant" — the connection/key handle (topology track) **and** the set of enabled modules (this track). Registry resolution becomes a method on / function of `TenantScope`, never a process-global read. This keeps "which shard / which key / which modules" a single deployment-provisioned object, not scattered application logic.
- Thread an optional tenant dimension through `defaultReviewClassFor`, `actionCategoryFor`, the `actionHandlers`/`policyRules` lookups, and `classifyAction`'s registered-rule set — **with a `GLOBAL` default** so first-party contributions (always-on) and existing call sites keep working unchanged until the topology track lands. Per-tenant resolution = global first-party set ∪ per-tenant-enabled plugin contributions.

**Files:**
- New migration `db/migrations/<ts>_plugin_installs.sql` — per-tenant install records (`tenant_id`, `plugin_id`, `version`, `enabled`, `installed_at`, RLS policy + `tenant_id` per the migration rules in `CLAUDE.md`). **Coordinate the timestamp with Codex's two uncommitted migrations** (`20260616230000`, `20260616231000`).
- New `src/persistence/plugin-installs.ts` — `withTenant`-scoped reads/writes (per the tenant-context-required rule).
- `src/plugins/bootstrap.ts:35-54` + `src/plugins/loader.ts` — split "register a contribution into the global catalog of *available* modules" from "*activate* it for a tenant." First-party = available + globally active; external = available, per-tenant active via install record.
- Resolution call sites: `src/hypervisor/{review-classes,classifier,policies}.ts`, `src/domain/operator-authority.ts`, `src/jobs/outbound-action.ts` (`actionHandlers.get` at `:1371`) — accept the tenant dimension, default `GLOBAL`.
- Operator surface: a **new** server-rendered route file (e.g. `src/web/operator/plugins.tsx`) for per-tenant enable/disable — **do not edit `witness-inbox.tsx`** (live Codex). Authorization via the `requireRole('owner')` pattern (DeepSec SEQ4). **JS LAW:** Hono JSX + HTMX, progressive enhancement only; the enable/disable POST is server-validated and authoritative. A client-side validator (e.g. "this plugin conflicts with X") may draw from the **same** ruleset that the server enforces — encouraged, never required.
- Cross-tenant analytics over installs (if ever needed) goes through a **separate encrypted read path**, never by weakening the per-tenant scope (`c7e598d3e007` nuance 2).

**Exit criteria:**
- A plugin can be enabled for tenant A and disabled for tenant B; tenant B's `classifyAction` / `actionCategoryFor` / handler dispatch / policy enforcement do **not** see the plugin's contributions (integration test, real Postgres, RLS-verified).
- The resolution path is a function of `TenantScope`; no resolution function reads a process-global Map directly in the per-tenant path. `TenantScope` shape is the **same** seam the topology track threads the shard connection string / key through (interface co-signed by both tracks).
- First-party contributions remain globally active with zero per-tenant install record required (Open Q2 confirms opt-out vs opt-in).
- Per-tenant enable/disable operator page works with **JS disabled** (server-rendered, HTMX-progressive).

## File-Level Change Summary

| File | Phase | Change |
|---|---|---|
| `src/hypervisor/review-classes.ts` | 0,3,4 | dup guard on `registerActionTypeReviewClass`; retire exhaustive `Record` as load-bearing |
| `src/hypervisor/policies.ts` | 0,2,3 | dup guard on `registerPolicyRule`; combined known-key gate; non-numeric `amountCents` → violation |
| `src/hypervisor/policy-schema.ts` | 0,2 | dup guard on `registerPolicySchema`; require schema+rule pairing |
| `src/hypervisor/classifier.ts` | 3 | `registerEscalationRule`; present-but-non-numeric → escalate `sensitive` |
| `src/domain/operator-authority.ts` | 1 | `registerActionCategory` overlay; enumerate first-party categories; fail-closed unknown default |
| `src/jobs/outbound-action.ts` | 0,4,6 | dup guard on `registerActionHandler`; tenant-scoped dispatch lookup (`:1371`) |
| `src/plugins/loader.ts` | 0,1,2,6 | namespace assert; register category + schema; tenant-scoped activation; (coord) handler-path containment |
| `src/plugins/manifest.ts` | 1,2,5,SEQ12 | category + schema fields; (coord) tier auto-promotion, `verifiedId` gate, namespace reservation |
| `src/plugins/bootstrap.ts` | 6 | split available vs per-tenant active |
| `src/domain/role-catalog.ts` | 5 | (gated) open `RoleId` + role manifest contribution |
| `src/agents/role-gating.ts` | 5 | (gated) open `ToolGateName`, fail-closed unknown |
| `src/domain/define-action.ts` *(new)* | 4 | `defineAction()` atomic fan-out factory |
| `src/plugins/namespace.ts` *(new)* | 0 | `assertPluginNamespaced` |
| `src/persistence/plugin-installs.ts` *(new)* | 6 | per-tenant install CRUD (`withTenant`) |
| `db/migrations/<ts>_plugin_installs.sql` *(new)* | 6 | per-tenant install table + RLS (coord timestamp) |
| `src/web/operator/plugins.tsx` *(new)* | 6 | per-tenant enable/disable, owner-gated, HTMX-progressive |
| `tests/unit/*`, `tests/integration/*` | all | per-phase coverage; extend `plugin-loader.test.ts`, `role-catalog.test.ts` |

## Risks

1. **Hot-path signature churn (P6).** `classifyAction` is called in 9+ sites; threading a tenant dimension risks a large diff and merge conflicts. **Mitigation:** `GLOBAL` default param; migrate call sites incrementally; land P6 behind the default so behavior is unchanged until topology is ready.
2. **Collision-guard-throws crashes startup (P0).** If any first-party module double-registers today, flipping to throw will crash boot. **Mitigation:** audit double-registrations before the flip; `__test_clear*` hooks already isolate tests.
3. **Fail-closed category default breaks first-party work actions (P1).** First-party work types currently depend on the `'work'` fallback. Flipping the default before enumerating them would make `send_email_reply` etc. owner-only. **Mitigation:** the explicit sequencing constraint — register every first-party category **before** flipping the default; guarded by the parity test.
4. **Namespace end-to-end mismatch (P0).** If a plugin's agent-facing tool emits a bare action_type while registration namespaces it, resolution falls back to UNKNOWN. **Mitigation:** the namespaced string is the single canonical id used for the tool name, the `actions.action_type` column, review-class, category, and handler.
5. **Opening `RoleId` reintroduces fail-open (P5).** Exhaustive role switches lose compile-time coverage. **Mitigation:** keep closed by default (Open Q3); if opened, every switch gains a fail-closed `default`.
6. **Migration-numbering collision with Codex (P6).** Two uncommitted Codex migrations exist. **Mitigation:** coordinate the new timestamp; never reuse `20260616230000`/`20260616231000`.
7. **SEQ12 handler-traversal overlap.** The `resolveHandler` path-containment fix touches `loader.ts`, shared with the plugin-trust track. **Mitigation:** single owner for the `loader.ts` hunk; see Codex coordination.

## Dependencies on Other Tracks

- **Topology / per-tenant shard+key track (`c7e598d3e007`)** — P6 is the **same boundary**. The `TenantScope` interface that carries the shard connection string / key handle must be the same object the registry resolves against. **Co-sign the `TenantScope` shape before either track implements P6.** The provisioning seam (`src/jobs/provisioning-service.ts` `effectiveExternalAuthorityForTenant`) already models per-tenant authority and is the natural neighbor for per-tenant install state.
- **Plugin-trust / SEQ12 track** — tier auto-promotion (`manifest.ts:24-26`), `verifiedId` T2 gate (`:88`), `reeve.` namespace reservation, and `resolveHandler` traversal containment (`loader.ts:185-213`) overlap this track's Phase 0 namespace guard and Phase 1/2 loader edits. Decide a single owner for `manifest.ts` + `loader.ts` hunks.
- **SSRF/egress track (SEQ2)** — `src/plugins/egress.ts:84` redirect bypass is a sibling plugin-security fix; not edited here but must land before any external plugin is loaded out of test.
- **Platform-admin / role-gates track (SEQ1/SEQ4)** — the P6 operator enable/disable page reuses the `requireRole('owner')` pattern that track establishes.
- **CLAUDE.md update (`687a21071349`)** — the "When Adding an Agent Role" rewrite is an output of P4 and should land with it.

## Codex-Coordination Notes

- **Do NOT touch (live Codex slice):** `src/alarms/*`, `src/observability/baton/*`, `src/persistence/{alarm-state,baton-taint-violations}.ts`, `src/web/operator/witness-inbox.tsx`. DeepSec **SEQ13** (witness cross-tenant leak) and **SEQ14** (taint-alarm evidence loss) are *their* findings — feed recommendations, do not patch.
- **Coordinate hunks (live-modified by Codex):** `src/config/env.ts`, `src/web/server.ts`, `Makefile`, `src/adapters/email/resend.ts`, `ops/scripts/check-prod-env.ts`. P6 wiring of per-tenant bootstrap likely needs a `server.ts` hunk (bootstrap is wired there + `src/bin/simulate.ts`) and possibly an `env.ts` feature flag — request these as isolated hunks rather than editing alongside Codex.
- **New files preferred over edits** wherever possible (`define-action.ts`, `namespace.ts`, `plugin-installs.ts`, `web/operator/plugins.tsx`) to minimize overlap.
- Sequence start: P0 + P1 are fully SAFE (no Codex overlap) and should go first to bank the security wins while the live slice settles.

## Open Questions for Jeremy

1. **Gap 1 union reconciliation:** Fully migrate first-party action types off the `ActionType` union / `DEFAULT_REVIEW_CLASS` Record into the self-registering `defineAction()` factory (true zero-core-file), keeping `ActionType` only as an optional branded literal for autocomplete? Or keep the exhaustive Record as a compile-time exhaustiveness aid and only route *new* types through the factory? (Recommendation: full migration, retain the branded literal.)
2. **Per-tenant default posture (P6):** Are first-party plugins (e.g. TCPA) **opt-out** (globally active, a tenant can disable) while external/marketplace plugins are **opt-in** (require an install record)? i.e., is the per-tenant boundary a denylist for first-party and an allowlist for external? (Recommendation: yes.)
3. **Open `RoleId` / `ToolGateName` (P5)?** Do standalone instances need additive *roles* (forcing `RoleId` and `ToolGateName` open, weakening exhaustive role switches), or do extra roles only ever ship as first-party code (keep unions closed)? (Recommendation: keep closed for v0/v1; defer.)
4. **Migration ownership (P6):** Who owns the `plugin_installs` migration timestamp given Codex's two uncommitted migrations, and is a per-tenant install table acceptable now or deferred until the topology track defines `TenantScope`?
5. **Incremental landing (P6):** Acceptable to land per-tenant resolution behind a `GLOBAL`-default tenant dimension so the large signature change merges incrementally and is dormant until the shard topology track is ready?
