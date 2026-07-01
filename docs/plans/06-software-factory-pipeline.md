# Reeve Software-Factory Pipeline

**Author:** Claude (bounded plan only — no code written; live Codex work present in this checkout)
**Date:** 2026-06-30
**Status:** Execution plan for review by Jeremy; coordinate with the live alarms/baton/witness Codex slice before any edit.

## Objective

Stand up a software factory inside reeve where a user submits a **SPEC**, **FEATURE-REQUEST**, or **BUG** (with an *optional, never-required* **TECH SPEC**); the factory runs a **codified comprehensiveness review loop** that, after a capped number of rounds, may request more information from the user; it then "crunches" the accepted intake into a **functional PR shaped as an additive-only module**; the user clicks a link to an **ephemeral demo instance of reeve** seeded with default data, evaluates it, and approves or gives feedback; on approval the PR **merges under a Segregation-of-Duties (WSF) gate**. Modules are **additive-only** (a feature touches **zero core files**, contributes only namespaced + guarded plugin contributions, and is **per-tenant enable**). **Top-tier standalone** customers get the factory *and* their own reeve instance, so a feature they add lands on **their shard**; other tenants pick-and-choose from a per-tenant module catalog.

This is **gap-closing, not greenfield**: reeve already has the plugin manifest→loader→bootstrap subsystem and the `registerActionHandler` / `registerPolicyRule` / `registerRole` / `registerActionTypeReviewClass` registries. The factory builds on them; the unbuilt parts are (a) the enforcement that makes a module *provably* additive-only, (b) the factory surface itself, (c) the ephemeral demo substrate, and (d) per-tenant scoping — which is the **same boundary** as the per-tenant shard topology, seen from the other side.

## Current State (file:line evidence)

### The module shape already exists
- `src/plugins/manifest.ts` — `PluginManifest` + `validateManifest()`. Contributions are `actionTypes`, `policyRules`, `complianceComponents`, `projections` (`ManifestContributions`, lines 34-49). `id` is regex-validated to `namespace.name` snake_case (line 137); `egress` is a hostname allowlist (line 104); `scheduledWork` declares cron + `maxDurationSeconds` (lines 75-81); tiers `T0|T1|T2` (line 27).
- `src/plugins/loader.ts` — `loadPlugin()` reads `manifest.json`, validates, resolves `handler#export` references against the plugin dir (`resolveHandler`, lines 185-213), and wires contributions: `registerComplianceComponent` (line 107), `registerActionTypeReviewClass` + `registerActionHandler` (lines 113-119), `registerPolicyRule` (lines 124-127). `loadPluginsFromDirectory()` (line 149) loads every dir under a parent.
- `src/plugins/bootstrap.ts` — `bootstrapFirstPartyPlugins()` loads `plugins/*` **process-wide** (lines 35-54); "per-tenant install lands in a later slice" is explicitly deferred (loader.ts lines 14-28).
- `src/plugins/egress.ts` — `pluginFetch()` enforces the manifest egress allowlist (lines 50-101).
- `plugins/reeve-tcpa/manifest.json` — the canonical module: a `complianceComponents` contribution, `egress: []`, no handler module. This is the shape a factory-produced module copies.

### The registries the factory must contribute to (and their gaps)
Per kindex `687a21071349` (registry status-correction posture map), the registries have largely landed but have **enforcement gaps** that block "additive-only" safety:
- `src/jobs/outbound-action.ts:707` — `registerActionHandler()` (the outbound switch is gone). **No duplicate guard** → a later module silently overwrites `issue_refund` / `send_email_reply` (capability shadowing).
- `src/hypervisor/policies.ts:176` — `registerPolicyRule()` (the `applyRule` switch is gone). **No duplicate guard.** Loader registers the rule **but not its schema** → plugin policy rules are treated `POLICY_UNAVAILABLE` and held forever (gap 5).
- `src/hypervisor/review-classes.ts:128` — `registerActionTypeReviewClass()` overlays a `Map` (lines 126-148). Plugin action types already bypass the `ActionType` union via the overlay (line 145) — **good**; this is why action-type contributions can be additive. **No duplicate guard.**
- `src/domain/role-catalog.ts:153` — `registerRole()` (full 7-role catalog). Has a duplicate guard (line 154). `RoleId` is a **closed union** (lines 123-132) → a module **cannot** contribute a new agent role today (gap 6).
- `src/domain/operator-authority.ts:48` — `actionCategoryFor()` uses **closed `ReadonlySet`s** (lines 26-42) and falls back to `'work'` for unknown types (line 56). **This is an authorization-isolation bug**: a module's `restricted`/`financial` action becomes category `work`, decidable by the wrong operator roles (gap 3). The comment even admits it (lines 44-47).
- `src/hypervisor/classifier.ts:32-35` — payload escalation is a **hardcoded array** (`largeQuoteRule`, `refundLargerThanZeroRule`); no `registerEscalationRule` (gap 2).
- **All registries are process-global** — every loaded plugin is active for **all** tenants fleet-wide (gap 7).

### Topology / isolation
- `src/jobs/provision-tenant.ts` — per-tenant Telnyx provisioning, idempotent via the operation-manifest (`PROVISION_NUMBER_OP_KIND`, `provisionOpId`). The pattern (operation-manifest + reconcile probe) is the template for idempotent demo provisioning.
- Isolation decision (kindex `c7e598d3e007`, Sim-endorsed): top-tier standalone = **per-tenant Postgres shard + per-tenant encryption key**; **keystone = the core must be shard-agnostic** (application code knows only "the connection string / key for THIS tenant"); the same core serves shared-shard+RLS (lower tier). **Per-tenant-key on a shared shard is the intractable anti-pattern — never do it.** Key escrow in a separate KMS. Cross-tenant analytics via a separate encrypted read path, never by weakening a shard boundary.
- **Unification:** "registry per-tenant scoping" (gap 7) and "topology per-tenant shard" are the **same unbuilt boundary**. Phase 5 builds it once.

### Harness / seed (demo substrate)
- `src/persistence/tenant-public-profile-seeder.ts` — `seedPublicProfileFromVertical()` converts a detected vertical into a publishable starter profile; idempotent (only seeds when no profile exists).
- `src/domain/vertical-catalog.ts` (`getVertical`, archetypes) + `tests/integration/persistence/tenant-vertical-seeding.test.ts`.
- `src/persistence/demo-chat.ts`, `src/web/marketing/demo-chat.ts`, `tests/e2e/demo-chat.test.ts` — an existing seeded demo surface.
- `src/simulation/runner.ts` + `src/simulation/scenarios/*` — deterministic scenario driver; isolation decision item (5) calls for "faker + fixed seed = reproducible" — this is the demo seed engine.

### Deployment substrate
- `fly.staging.toml` / `fly.production.toml` — Fly.io apps, two process groups (`app` = `node dist/web/server.js`, `poller` = `node dist/bin/poller.js`), Neon Postgres. `Dockerfile`, `docker-compose.yml`.
- `Makefile` — `deploy-staging` / `deploy-prod`, `migrate`, `migrate-create`. These are the levers an ephemeral-demo provisioner pulls.

### Web surface mounting
- `src/web/server.ts` — routes mount via `app.route('/', xRoutes())` (lines 289-441). Operator UI is Hono JSX + HTMX + Tailwind CDN; each `.tsx` renders its own document shell (no central layout file). Factory routes mount here (live-modified by Codex — coordinate).

### WSF spine reference
Source: `/Users/jmcentire/Code/MEA/.../docs/SOFTWARE-FACTORY-PLAYBOOK.md` (and Wander directive kindex `f0826376ecba`). The load-bearing patterns the factory must apply:
- **Content-addressed SoD manifest** (§7.3): implementer identity bound to verified git authorship; verifier ≠ implementer; approver resolves to an *enrolled* human; tamper-evident digest; write refuses on any SoD violation. Promoted candidate→staging→prod with the **same digest**.
- **Verified-author binding + human-only allowlist** (§3.7): `humans.yaml` positive allowlist + fnmatch denylist (`claude*`, `codex*`, `gemini*`, `*bot`) + builtin denylist; **DENY ALWAYS WINS** — an agent identity can never approve.
- **No-agent-does-consequential-actions / ≥2-approver gate** (§1, §2): no PR auto-merges on consequential surfaces; implementer ≠ verifier ≠ approver, enforced mechanically.
- **No-JS multi-step wizard** (§7.1): each step GET renders a form; POST carries CSRF + hidden state; 303 PRG to next; state in URL + hidden inputs.
- **Design system + paint layer** (§7.9): tokens-driven, zero-templated-default UI.
- Reeve already has the **evidence-gate shape**: `ops/scripts/check-release-evidence.ts` (NEW, live Codex) is a zod-validated gate manifest (`gateSchema`: `id`, `required_for`, `status`, `owner`, `evidence`). This is the natural carrier/sibling for the WSF SoD manifest — reuse, don't duplicate.

## Cross-Cutting Constraints (apply to every phase)

- **JS LAW (clarified):** JS is progressive enhancement only; **server-side validation is authoritative**. A client-side validator drawing from the **same ruleset** as the server is encouraged. Nothing in the intake, review, or demo flow may be necessary-JS — use the no-JS PRG wizard pattern.
- **Additive-only modules:** a factory-produced feature touches **zero core files** — only `plugins/<namespace>/**` and `db/migrations/<namespace>_*.sql`. Contributions are namespaced and guarded. This is *enforced mechanically* (Phase 0), not by convention.
- **Untrusted input:** user submissions (and especially anything an LLM helps draft from them) are untrusted; every agent prompt carries the untrusted-input frame; the comprehensiveness **gate** is codified rules in `domain/`, never the prompt.
- **Tenant context:** every factory business-table query sets `app.current_tenant_id` via `withTenant(...)`; RLS-verified in integration tests.
- **New module boundary:** factory code lives in a new `src/factory/` (meta-plane) + `src/web/factory/` surface. Add both to `CLAUDE.md` "Module Dependency Rules" and `.dependency-cruiser.cjs`. Proposed boundary: `factory/` imports from `domain/`, `persistence/`, `jobs/`, `adapters/` (it is jobs-like / control-plane); `web/factory/` follows the `web/` rule (no direct `adapters/`).

---

## Phase 0 — Additive-Only Enforcement + Factory Skeleton (foundation; blocks everything)

**Why first:** the product promise ("a feature they add lands on their shard, other tenants pick-and-choose") is only *safe* if a module provably cannot touch core, cannot shadow a core capability, and is correctly authorized. These are the gap-closing items from kindex `687a21071349`.

**Work:**
1. **Fix the authorization-isolation bug (gap 3).** `src/domain/operator-authority.ts`: replace the closed `ReadonlySet`s with a `registerActionCategory(actionType, category)` overlay consulted by `actionCategoryFor()` before the `'work'` fallback. `src/plugins/loader.ts`: in the `actionTypes` loop (lines 111-121), call `registerActionCategory(entry.type, derivedCategory)` — derive category from `reviewClass` or add an explicit `category` field to `ManifestActionTypeContribution` (`src/plugins/manifest.ts`).
2. **Duplicate guards + namespacing (gap 4).** Add a duplicate guard to `registerActionHandler` (`outbound-action.ts:707`), `registerPolicyRule` (`policies.ts:176`), `registerActionTypeReviewClass` (`review-classes.ts:128`) that **throws** on a second registration of the same key — except first-party reserved keys. In `validateManifest` (`manifest.ts`), enforce that every contributed `actionTypes[].type` and `policyRules[].key` is **prefixed with the plugin's `namespace.`** (the `id` already validates this shape; extend it to contributions). This makes capability-shadowing structurally impossible.
3. **Wire plugin policy schema + category (gap 5).** `loader.ts` lines 123-127: also call `registerPolicySchema(entry.key, ...)` so plugin policy rules actually evaluate instead of being held `POLICY_UNAVAILABLE`.
4. **Escalation-rule registry (gap 2).** `src/hypervisor/classifier.ts`: replace the hardcoded `rules` array (lines 32-35) with a registry (`registerEscalationRule`) seeded with the two built-ins; a manifest may contribute escalation rules. (Lower priority — most modules need only action-type/policy/compliance; can ship as a thin stub if time-boxed.)
5. **The additive-only path guard.** New `ops/scripts/check-additive-only.ts` (mirrors `check-release-evidence.ts` shape: zod-validated, hermetic, no network) + `ops/factory/protected-paths.yaml` (the narrow protected-surface registry per WSF §3.7). Given a PR diff + a declared module namespace, it **fails** if any changed path is outside `plugins/<ns>/**` or `db/migrations/<ns>_*.sql`. New `Makefile` target `check-additive-only` (coordinate placement with Codex's Makefile edits).
6. **Factory module skeleton.** Create `src/factory/` and `src/web/factory/` with interface-only placeholders; register the boundary in `CLAUDE.md` + `.dependency-cruiser.cjs`.
7. **Exercise the full path.** Extend `plugins/reeve-tcpa` with a real handler module (it currently has none) so an action-type contribution round-trips through loader → registries end-to-end as the reference.

**Exit criteria:**
- A plugin contributing a `restricted`/`financial` action type resolves to the **correct** operator-authority category (not the `'work'` fallback) — integration test asserts a wrong-role operator **cannot** decide on it.
- A second registration of an existing handler/policy-key/review-class **throws** (no silent shadow) — unit test.
- A manifest whose contributed action-type/policy-key is **not** namespace-prefixed is **rejected** by `validateManifest` — unit test.
- A plugin-contributed policy rule **actually evaluates** (not held `POLICY_UNAVAILABLE`) — integration test.
- `check-additive-only.ts` passes on a diff confined to `plugins/<ns>/**` and **fails** on a diff that touches any core file — hermetic test.
- `reeve-tcpa` round-trips an action handler through the loader; `make verify` green.

---

## Phase 1 — Intake + Comprehensiveness Gate

**Why:** the front door. Accept SPEC | FEATURE_REQUEST | BUG (+ optional TECH_SPEC) and decide, by **codified rules**, whether the submission is buildable or needs more info — looping a capped number of times before asking the user.

**Work:**
1. **Schema.** New `db/migrations/<ts>_factory_intake.sql`:
   - `factory_submissions` (`id`, `tenant_id`, `kind` enum `spec|feature_request|bug`, `title`, `body`, `tech_spec` nullable, `status` enum `intake|needs_info|comprehensive|generating|in_demo|approved|merged|rejected`, `submitted_by`, `created_at`).
   - `factory_reviews` (`submission_id`, `round` int, `verdict` enum `comprehensive|needs_info|feedback`, `gaps` jsonb, `created_at`).
   - `factory_info_requests` (`submission_id`, `round`, `questions` jsonb, `answered_at` nullable).
   - All carry `tenant_id` + an RLS policy (CLAUDE.md hard rule).
2. **Persistence.** `src/persistence/factory-submissions.ts` — `withTenant`-scoped CRUD + state transitions; append every transition to the append-only `events` log via `appendEvent`.
3. **Codified comprehensiveness rules (domain, pure).** `src/domain/factory/comprehensiveness.ts` — a **registry of pure predicates** (same shape as `policies.ts`): e.g. has-problem-statement, has-acceptance-criteria, names-affected-surface, has-concrete-example, scope-is-additive-expressible. Returns `{ verdict, gaps[] }`. No vendor SDK (domain rule). The **gate is these rules**, not an LLM.
4. **Loop orchestration.** `src/factory/comprehensiveness-loop.ts` — runs rounds; an optional LLM assist (`src/agents/factory-analyst.ts` + `src/agents/prompts/factory-analyst.md`, untrusted-input frame) *proposes* gap descriptions, but the codified rules *decide*. After `MAX_AUTONOMOUS_ROUNDS` (codified constant, e.g. 3) with unresolved gaps → emit a `factory_info_requests` row and set status `needs_info`. This is the "after a few reviews, per codified rules, request more information" requirement.
5. **Intake UI (no-JS).** `src/web/factory/intake.tsx` — Hono JSX + HTMX, no-JS multi-step PRG wizard (WSF §7.1): each step GET renders a form, POST carries CSRF + hidden state, 303 to next. The TECH_SPEC step is **skippable** (never required). Optional JS validator drawing from the **same** `comprehensiveness.ts`-exported ruleset (JS LAW: same ruleset, progressive enhancement). Mount in `src/web/server.ts` (coordinate hunk with Codex).

**Exit criteria:**
- A submission persists with tenant context and an audit trail; RLS verified.
- The comprehensiveness loop runs **deterministically** over codified rules (same input → same verdict), independent of any LLM.
- After the codified round cap with unresolved gaps, the loop produces a structured `needs_info` request to the user; a comprehensive submission transitions to `comprehensive`.
- Intake completes end-to-end with **JavaScript disabled**.
- Submissions are handled as untrusted input (no injection path into the gate or downstream prompts) — a simulation-harness scenario asserts an injection-laden submission cannot flip its own verdict.

---

## Phase 2 — Module-PR Generation Against the Registry

**Why:** turn a `comprehensive` submission into a **functional, additive-only module PR** that loads into reeve via the existing plugin subsystem and is provably zero-core-touch.

**Work:**
1. **Module scaffold.** `plugins/_template/` — a module skeleton: `manifest.json` (namespaced id, declared contributions, `egress: []` by default), `handler.ts`, a namespaced migration stub, a namespaced UI fragment. The generator copies + fills it.
2. **Generator orchestration.** `src/factory/module-generator.ts` — runs in an **isolated git worktree** (WSF §3.3), invokes the lane agent to fill the scaffold from the submission, then runs hard gates **before** opening the PR: `validateManifest`, `check-additive-only.ts` (Phase 0), a throwaway `loadPlugin()` into a child process (proves it loads), and `make verify`. Opens the PR via `gh` with a **formal reviewer request** (`gh pr edit --add-reviewer`, WSF §3.5), never prose. (`gh`/`git` are adapter/shell concerns invoked from `factory/`.)
3. **Content-addressed SoD manifest.** `src/factory/evidence-manifest.ts` — sha256-digested record carrying spec digest, build/test results, **verified implementer identity**, verifier identity, and approver slots (WSF §7.3). **Reuse / extend** `ops/scripts/check-release-evidence.ts` + `ops/release-evidence.json` (live Codex files) as the carrier rather than inventing a parallel artifact — coordinate with Codex on whether release-evidence *is* the SoD manifest or a sibling schema.
4. **Verified-author binding + human-only allowlist.** `ops/factory/humans.yaml` (positive allowlist + fnmatch denylist `claude*`/`codex*`/`gemini*`/`*bot`, DENY-wins) + `src/factory/identity.ts` (resolve verified git author of the change range; `build_segregation_policy()` enforcing implementer ≠ approver). An agent identity can **never** resolve as approver — by construction.
5. **Egress safety precondition.** Because factory modules are **agent-authored** (untrusted under the human-only allowlist logic), the `pluginFetch` SSRF (`egress.ts:84`, kindex `9df1f34e8c1c`) **must be fixed** before any generated module loads outside test: `redirect:'manual'` + re-validate each `Location` host against the manifest allowlist + block private/link-local IPs. Likewise enforce the deferred manifest checks: tier auto-promotion (payment→T2, message-body→T1), `verifiedId` requirement for T2, and `resolveHandler` path-traversal containment (manifest.ts findings 2-3).

**Exit criteria:**
- A `comprehensive` submission yields a **plugin-shaped PR** that (a) passes `validateManifest`, (b) passes `check-additive-only` (touches zero core files), (c) loads via `loadPlugin()` in a throwaway process, (d) carries a content-addressed SoD manifest naming a **verified non-agent** implementer, with implementer ≠ approver enforced.
- An agent git identity is **rejected** as approver by `identity.ts` even if added to the allowlist (DENY-wins) — unit test.
- `pluginFetch` rejects an allowlisted-host→internal-host redirect — the SSRF regression test exists and passes.
- Generated module UI passes the styling gate (Phase dependency on STYLING track) and is no-JS-complete.

---

## Phase 3 — Demo Provisioning + Seeding (highest value, highest effort)

**Why:** "the user clicks a link to a demo instance of reeve populated with default data." This is the load-bearing, riskiest component: a PR branch becomes a running, seeded reeve the user can click into, then is torn down.

**Design — how a PR branch becomes a running seeded reeve, and why additive-only makes it safe:**
Two substrates, selected by the module's *own manifest*:
- **DEFAULT — shared-demo-tenant.** Because the core is **shard-agnostic** (the keystone) and modules are **additive-only + per-tenant enable**, a demo can be a **fresh disposable demo tenant** on a shared demo instance, with the PR's module enabled for *that tenant only*, seeded with default data, behind a signed expiring link. Cheap, fast; the additive-only + per-tenant-enable boundary is exactly what makes it safe — the module cannot affect other tenants or core, and the tenant is disposable.
- **ESCALATE — isolated Fly Machine + Neon branch.** When the manifest declares **schema migrations** or **`scheduledWork`** (the manifest already declares these), provision an isolated ephemeral Fly Machine (`reeve-demo-pr<N>`, built from the PR Dockerfile) against a **Neon copy-on-write branch** (fast, disposable), seeded the same way. This is the manifest-driven decision; no per-PR judgement call.

**Work:**
1. **Provision.** `src/factory/demo/provision.ts` — idempotent via the operation-manifest pattern (reuse `provision-tenant.ts` + `src/observability/operations`). Default path mints a demo tenant + enables the module for it; escalated path shells `ops/factory/demo-fly.sh` (mirrors `deploy-staging`) + Neon branch API.
2. **Seed.** `src/factory/demo/seed.ts` — **deterministic** (faker + fixed seed, per isolation decision item 5) reusing `tenant-public-profile-seeder.ts`, `vertical-catalog`, and `demo-chat` seeders: a vertical archetype + sample customers/messages so the user can actually exercise the new feature.
3. **Link.** `src/factory/demo/link.ts` — a signed, **expiring** magic link scoped to the demo tenant (reuse `src/web/auth/tokens.ts` patterns); store `token_hash` only.
4. **Teardown + reaper.** `src/factory/demo/teardown.ts` (drop demo tenant / destroy Machine + Neon branch) + a pg-boss cron **reaper** in `src/jobs/scheduler.ts` (live-modified — coordinate hunk) that guarantees TTL teardown even if the user never returns.
5. **Schema.** `db/migrations/<ts>_factory_demos.sql` — `factory_demos` (`submission_id`, `demo_kind` enum `shared_tenant|isolated_machine`, `url`, `token_hash`, `expires_at`, `status`, `tenant_ref`/`shard_ref`) + RLS.
6. **Env.** New `FACTORY_*` vars (demo Fly token, Neon API key, demo base URL) in `src/config/env.ts` (live-modified — add in a separate block, coordinate).

**Exit criteria:**
- Clicking the PR's demo link opens a **running reeve** seeded with default data that exercises the new module.
- The demo is **isolated**: a simulation-harness/property assertion shows it cannot read or affect any other tenant or core (mirrors `cross-tenant-isolation` scenario).
- Provisioning is **idempotent** (re-fire never double-provisions; reuse the operation-manifest claim).
- A reaper guarantees **no demo outlives its TTL**; orphaned demos are reclaimed — integration test simulates an abandoned demo.
- The escalate path triggers automatically when (and only when) the manifest declares migrations or scheduled work.

---

## Phase 4 — Approve / Feedback / Gated Merge

**Why:** "on approval the PR merges." Reconciled with WSF: **no agent merges a consequential change; a named human is the gate.**

**Work:**
1. **Review surface.** `src/web/factory/review.tsx` — links to the live demo, renders the module's **capability declaration** (what action types / projections / egress / policy keys it contributes) and the SoD-manifest summary. Approve and Feedback are POST→303 (no-JS).
2. **Merge gate.** `src/factory/merge-gate.ts` — verifies, fail-closed: all hermetic gates green (`check-additive-only`, `validateManifest`, tests), SoD manifest present and digest-matched, **implementer ≠ approver**, approver resolves to an **enrolled human** (`identity.ts` + `humans.yaml`). For **consequential** modules (those auto-promoted to T1/T2 or declaring `restricted`/`financial` action types), require **≥2 enrolled-human approvers**. The gate produces a **decision package**; the merge itself is performed only when the gate passes. **No agent performs the merge.**
3. **Auto-merge boundary (the product-vs-WSF reconciliation).** For **T0 additive-only** modules with all hermetic gates green, the **user's single approval suffices** — the mechanical gates *are* the second reviewer (they refute incorrectness without a human). T1/T2/consequential always require a second enrolled human. (Surface this to Jeremy — open question 1.)
4. **Feedback loop.** A `feedback` verdict writes a `factory_reviews` row and re-enqueues generation (Phase 2) with the feedback appended as constraints — or, if the feedback exposes a spec gap, re-opens comprehensiveness (Phase 1) without losing the submission thread.
5. **Audit.** Every transition (`approved`, `merged`, `feedback`, `rejected`) appends to the append-only `events` log.

**Exit criteria:**
- Approval triggers a merge **only** when the WSF gate passes (manifest present + digest-matched, implementer ≠ approver, enrolled-human approver(s), all hermetic gates green).
- An agent identity can **never** satisfy the approver requirement (DENY-wins) — test.
- A consequential (T1/T2) module **cannot** merge on a single approval — test.
- Feedback re-routes to regeneration (or comprehensiveness) without losing the submission thread; the thread is fully reconstructable from the audit log.

---

## Phase 5 — Per-Tenant Module Catalog (= per-tenant registry scoping == topology shard boundary)

**Why:** "other tenants can pick-and-choose available modules" and "top-tier customers' features land on their shard." This is gap 7 (registries process-global → per-tenant) **and** the topology per-tenant shard — the **same unbuilt boundary**, built once. **Keystone:** the core stays shard-agnostic — it knows only "the connection string / key for THIS tenant."

**Work:**
1. **Catalog schema.** `db/migrations/<ts>_tenant_module_catalog.sql` — `tenant_module_enablement` (`tenant_id`, `plugin_id`, `enabled`, `installed_at`, `manifest_digest`, `consent_event_id`) + RLS. On a standalone shard, the same table lives on that shard.
2. **Per-tenant registry scoping (gap 7).** `src/plugins/tenant-scope.ts` — contribution lookups (action handlers, policy rules, review-class overlay, action categories) consult tenant enablement at resolution time: a module's contributions apply **only** for tenants that enabled it. First-party plugins default to all-tenant (preserve current behavior); only factory/marketplace modules require explicit per-tenant enable. Touches the lookup sites in `outbound-action.ts`, `policies.ts`, `review-classes.ts`, `operator-authority.ts` — be careful these are also the gap-0 edit sites; sequence so Phase 0 lands first.
3. **Catalog UI.** `src/web/operator/marketplace.tsx` (or extend `integrations.tsx`) — browse available modules; per-tenant install is **owner-only**, with the scoped capability-consent flow from `docs/plugin-marketplace.md` §4 ("install is per-tenant, not per-instance"). Records consent on the audit chain.
4. **Shard-agnostic router (topology keystone).** `src/factory/topology/shard-router.ts` — given a tenant, return the connection string + encryption key for THIS tenant: shared-shard for lower tier, dedicated shard + KMS key for standalone. The **key boundary aligns with the shard boundary** (never per-tenant-key on a shared shard). Standalone module landing is then a **provisioning change, not a code change** (the keystone payoff). Cross-tenant analytics, if ever needed, goes through a separate encrypted read path (per the isolation decision), never by weakening a shard boundary.

**Exit criteria:**
- A merged module is installable **per-tenant** (owner consent, audit-logged); a tenant that has not enabled it sees **none** of its action types / policy rules / UI — the gap-7 isolation integration test.
- A module enabled for tenant A is **invisible** to tenant B — property test (mirrors `cross-tenant-isolation`, fast-check permutations).
- For a standalone top-tier tenant, the same module deploys to **their shard** via the shard-agnostic router with **no core code change** (provisioning-only) — verified by provisioning a test shard programmatically and running the module's tests against it.
- The same core binary serves both a shared-shard+RLS tenant and a per-shard standalone tenant in the test harness.

---

## Risks

1. **`pluginFetch` SSRF (egress.ts:84, kindex 9df1f34e8c1c) — HARD BLOCKER.** Factory modules are agent-authored = untrusted. An allowlisted host can 302→`169.254.169.254` (cloud metadata) or internal services. Must fix (`redirect:'manual'` + Location re-validation + private-IP block) **before any generated module loads out of test**. Gates Phase 2/3.
2. **Unenforced manifest security (kindex 9df1f34e8c1c findings 2-3):** tier auto-promotion, `verifiedId` for T2, and `resolveHandler` path-traversal are all stubs today. A generated handler reference with `../` escapes the plugin dir → arbitrary import. Must enforce before agent-authored modules load.
3. **Auto-merge vs WSF tension.** The product promise ("on approval the PR merges") collides with "no-agent-does-consequential-actions." The Phase-4 boundary (T0 single-approval / T1+ two-human) is a *proposal*; if Jeremy wants a second human on **every** merge, the product copy must change to "approval queues for final human merge." Open question 1.
4. **Demo blast radius.** A buggy generated module on a shared demo instance. Mitigated by additive-only + per-tenant enable + disposable tenant + manifest-driven escalation to an isolated Machine for schema/scheduled modules. Residual: a module that abuses `egress`/`scheduledWork` — bounded by the (now-enforced) egress allowlist and `maxDurationSeconds`.
5. **Per-tenant registry scoping is a deep refactor** of process-global registries (Phase 5) at the same sites Phase 0 edits; risk of regressing first-party all-tenant behavior. Mitigation: first-party defaults to all-tenant; only factory/marketplace modules require explicit enable; land Phase 0 before Phase 5.
6. **Topology/shard-router is the largest unbuilt piece** and may slip; the shared-shard+RLS tier must work first (standalone is additive). KMS key-escrow DR is its own sub-project.
7. **Closed `RoleId`/`ToolGateName` unions (gap 6).** A module that needs a *new agent role* cannot be additive today. Scope v1 factory output to action-type/policy/compliance/UI modules; defer plugin-role contribution. Open question 6.
8. **Cost.** Per-PR Fly Machines + Neon branches cost real money; an abandoned-demo reaper and a default-to-shared-tenant path are the cost controls. Confirm budget (open question 2).

## Dependencies on Other Tracks

- **MODULE-REGISTRY track** — Phase 0 **is** the gap-closing registry work (kindex `687a21071349` gaps 2-5); Phase 5 is gap 7. The factory cannot produce *safe* additive-only modules until gaps 3/4/5 close. This plan and the registry track must not double-edit the same registry sites — sequence Phase 0 as the shared foundation.
- **TOPOLOGY track** — Phase 5 standalone landing depends on the shard-agnostic connection/key router (the keystone) + KMS key escrow. **Unified** with registry per-tenant scoping (kindex `c7e598d3e007`): build the boundary once.
- **HARNESS track** — Phase 3 demo seeding reuses the seed generators (`tenant-public-profile-seeder`, `vertical-catalog`, `demo-chat`, simulation deterministic seed). The harness must expose a "provision shard programmatically + deterministic seed" API (isolation decision item 5).
- **STYLING track** — Phase 1/4 surfaces *and* every factory-produced module UI must obey the design-system rules (tokens-driven, zero-templated-default, JS-as-progressive-enhancement). The module-generator (Phase 2) must emit UI that passes the styling gate; the styling track must publish that gate.

## Codex-Coordination Notes

The live alarms/baton/witness slice is in this checkout. **Do not edit** `src/alarms/*`, `src/observability/baton/*`, `src/persistence/{alarm-state,baton-taint-violations}.ts`, `src/web/operator/witness-inbox.tsx`. For the shared/live-modified files, coordinate hunks:
- **`src/web/server.ts`** (live-modified) — factory routes mount via a new `app.route('/', factory…Routes())` block; append *after* the existing route block (e.g. after `witnessInboxRoutes()` at line 327), rebase onto Codex's server.ts, don't touch their hunks.
- **`src/config/env.ts`** (live-modified, +7) — add `FACTORY_*` env in a separate, clearly-delimited block; don't interleave with Codex's additions.
- **`Makefile`** (live-modified, +21) — add `check-additive-only`, `factory-demo-up/down` targets in their own section; coordinate placement.
- **`src/jobs/scheduler.ts`** (live-modified, +34) — the demo-reaper cron + comprehensiveness-loop tick mount here alongside Codex's alarm jobs; verify the pg-boss job names don't collide.
- **`ops/scripts/check-release-evidence.ts` + `ops/release-evidence.json`** (NEW Codex files) — the WSF content-addressed SoD manifest overlaps this conceptually. **Decide with Codex** whether release-evidence is extended to carry the SoD manifest or stays a sibling schema; do not duplicate the gate.
- **`src/jobs/outbound-action.ts` / `src/hypervisor/policies.ts`** — Phase 0/5 touch the registries here; confirm Codex's scheduler changes don't also register handlers at these sites.
- Use a kindex `coord` channel for ephemeral file-ownership deconfliction; capture durable factory decisions to kindex `audience=team`.

## Open Questions for Jeremy

1. **Auto-merge policy.** Does "on approval the PR merges" mean the user's single approval is sufficient for **T0 additive-only** modules (mechanical gates = the second reviewer), or must **every** merge carry a second enrolled human? This determines whether the surface says "merges" or "queues for final human merge."
2. **Demo substrate default.** Accept the tiered design — default **shared-demo-tenant** (cheap), **escalate to isolated Fly Machine + Neon branch** when the manifest declares migrations/scheduledWork? Or always-isolated (stronger, costlier)? What's the per-demo budget ceiling?
3. **Who is the "user"?** Existing reeve tenant operators (owner), prospective/external customers, or internal staff? This sets the auth surface, abuse controls, and whether intake lives under `/operator` or a public meta-plane surface.
4. **Comprehensiveness rules ownership.** Do you want to author the initial codified rule set, or should the plan seed a starter set (problem / acceptance / affected-surface / example / additive-expressible) for you to refine?
5. **Standalone module visibility.** When a top-tier customer's feature lands on their shard, is the module **also** published to the shared catalog for other tenants by default, or **private** to that customer unless they opt to publish?
6. **Plugin-role contribution (gap 6).** Is generating a **new agent role** in scope for v1, or do we constrain factory output to action-type / policy / compliance / UI modules (no new roles) until a real module needs one?
7. **Factory module boundary.** Confirm the proposed `src/factory/` dependency rule (imports `domain`/`persistence`/`jobs`/`adapters`; `web/factory/` follows the `web/` rule) and that adding it to `CLAUDE.md` + `.dependency-cruiser.cjs` is acceptable.
