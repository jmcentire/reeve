# Standards + Package Uplift

**Track type:** continuous / cross-cutting. Not a one-shot sprint — every numbered phase below is a self-contained, independently-shippable unit that lands behind `make verify` with parity proven, and the standards work (Phase 0 / Phase 7) is meant to be folded into every *other* track's slices going forward.

**Author note on authority (kindex `feedback_reeve_authority_contract`):** this is a plan only. Claude does bounded isolated implementation; Codex coordinates sequencing; Jeremy directs and accepts. Several open questions below are explicitly Jeremy's to decide (tag strategy, TS6 timing, remote-CI trigger) — do not self-select.

---

## 0. Objective

Get reeve's dependency posture from "floating, partly-unreproducible, drift-prone" to "every dependency pinned and intentional, every upgrade gated, `/about` cannot lie, factory build-standards codified." Specifically:

1. Re-verify and then act on the external stack-package claims (done below — see Current State).
2. Kill floating git refs on `@stack/*` and fix lockfile reproducibility.
3. Treat the five **deliberate** majors (zod+covenant as one unit, stripe, pg-boss, anthropic-sdk, typescript/@types/node) as reviewed migrations, not blind bumps.
4. Upgrade the **gate tools** (biome, dependency-cruiser) with proven rule parity so the gate never silently weakens.
5. Fold the deploy-only `audit:prod` gate into the local fail-closed gate, make `/about` self-truthing, and codify the build standards in `REVIEW.md`.

---

## 1. Current State (verified in-tree, 2026-06-30)

### 1.1 External-claim verification (this was the FIRST required step — the posture map could not anchor it)

`git ls-remote` against the three upstreams resolves as follows:

| Repo | Tags that exist | v0.1.1 SHA (resolved) | Default `HEAD` | Ahead of v0.1.1? | v0.1.2 tag? |
|------|-----------------|------------------------|----------------|------------------|-------------|
| `jmcentire/aegis` | v0.1.0 (`a2469b0`), v0.1.1 | `afae035d6e56402a35d465f81f3094868b883ca2` | `e99c0039…` | **Yes (untagged)** | **No** |
| `jmcentire/covenant` | v0.1.0 (`796f2a1`), v0.1.1 | `5fd706fd8a05e088793d137c97af00cd3ebfa270` | `7806d9fa…` | **Yes (untagged)** | **No** |
| `jmcentire/witness` | v0.1.0 (`ad94f9e`), v0.1.1 | `8a067270fc42ebb2d5de0aa42dfaac3c18ad6418` | `b793e5d6…` | **Yes (untagged)** | **No** |

**Findings that drive the plan:**
- The posture-map short SHAs (`afae035` / `5fd706f` / `8a06727`) **match** the resolved `v0.1.1` tag SHAs. The pins are real and correct.
- All three default branches carry **unreleased commits past v0.1.1**, but **no `v0.1.2` tag exists**. So there is nothing newer to *consume* unless we either (a) cut new upstream tags or (b) SHA-pin to a specific commit. This is the crux of the "cut-tags vs SHA-pin" decision — it is currently *un-decidable from the registry alone*, which is exactly why the posture map flagged it.

### 1.2 Lockfile reproducibility defect (confirmed)

- `package.json:37-39` declares `github:jmcentire/{aegis,covenant,witness}#v0.1.1` (resolves over **https**).
- `package-lock.json:2466 / 2474 / 2492` resolves them as `git+ssh://git@github.com/jmcentire/<pkg>.git#<sha>`. A fresh machine or any CI runner **without an SSH key + GitHub SSH trust** cannot `npm ci`. This silently works on Jeremy's box (SSH agent present) and breaks everywhere else.

### 1.3 zod ↔ covenant coupling (confirmed)

- `node_modules/@stack/covenant/package.json`: `peerDependencies.zod = ^3.23.0`, `dependencies.zod ^3.23.0`, `zod-to-json-schema ^3.23.0`.
- reeve `package.json:46` `zod ^3.23.0` (installed `3.25.76`).
- zod's **only** src import sites are three files: `src/config/env.ts`, `src/observability/baton/taint-client.ts`, `src/hypervisor/policy-schema.ts`. **Two of those three (`env.ts`, `baton/taint-client.ts`) are live Codex files** — see Codex-coordination.
- zod 3→4 is **gated** on covenant shipping a zod-4 peer. They are ONE coordinated upgrade. `aegis@0.1.1` has no deps; `witness@0.1.1` depends only on `hono`/`@hono/node-server` — neither is zod-coupled.

### 1.4 Deliberate majors (confirmed surfaces)

- **stripe** `^17.4.0` (installed `17.7.0`) → 22 pins the SDK's bundled API-version *type*. Three adapters set explicit API versions, and they are **already inconsistent**:
  - `src/adapters/payments/stripe-connect.ts:24` default `'2025-09-30.clover'`
  - `src/adapters/payments/stripe-billing.ts:31` `SDK_API_VERSION = '2025-02-24.acacia'`
  - `src/adapters/imports/stripe-imports.ts:27` `SDK_API_VERSION = '2025-02-24.acacia'`
  - All three cast a string literal `as Stripe.LatestApiVersion`. Bumping the SDK changes `LatestApiVersion`; the casts will compile but can silently desync the wire API version from the SDK's expectations → payment-correctness migration.
- **pg-boss** `^10.4.2` (installed `10.4.2`) → 12 = two majors on the job queue. Single instantiation `src/jobs/scheduler.ts:145 new PgBoss(env.DATABASE_URL)`; heavy `boss.work` / `boss.schedule` / `boss.createQueue` surface (scheduler.ts:88,168-448). pg-boss owns its own Postgres schema/tables → schema migration + scheduler API review.
- **@anthropic-ai/sdk** `^0.91.1` (installed `0.91.1`) → 0.109. Single file: `src/adapters/llm/anthropic.ts` (`this.client.messages.create(...)` at :58, uses `Anthropic.Tool.InputSchema`, `response.content` block discrimination, `response.usage.{input,output}_tokens`, `response.stop_reason`).
- **typescript** `^5.6.0` (installed `5.9.3`) → 6 and **@types/node** `^22` (installed `22.19.17`). `engines.node >=20.19.0`. Runtime-LTS alignment is a *decision*, not blanket-latest.

### 1.5 Gate tools (confirmed)

- **biome** `^1.9.0` (installed `1.9.4`); `biome.json:2` schema pinned `1.9.0`. Enforced rules to preserve: `noConsoleLog`, `noExplicitAny`, `noNonNullAssertion`, `noUnusedImports`, `noUnusedVariables`, `useConst`, `useTemplate`, plus formatter (single-quote, semicolons, trailing-all, width 100) and the `src/bin/**`+`scripts/**` `noConsoleLog:off` override (biome.json:20-31).
- **dependency-cruiser** `^17.4.3` (installed `17.4.3`) → 18. `.dependency-cruiser.cjs` encodes the entire module-boundary ruleset + three documented carve-outs + `dependencyTypesNot: ['type-only','type-import','dynamic-import']` semantics, `tsPreCompilationDeps: true`, `enhancedResolveOptions`, `includeOnly: '^src/'`. Any semantic drift here silently weakens the architecture gate.

### 1.6 `/about` drift (confirmed)

- `src/web/about.ts:26-30` hardcodes `'@stack/aegis':'0.1.1'`, `'@stack/covenant':'0.1.1'`, `'@stack/witness':'0.1.1'` as **string literals** (note: the grep "covenant import site" hits are these literals, *not* real imports — about.ts imports nothing from the stack).
- `tests/unit/about.test.ts` only asserts `body.deps['@stack/aegis']` is *defined* — it never checks the value. So bumping the pins makes `/about` lie with zero test failure. baton's `make stack-versions` cross-node drift check reads this exact shape (about.ts:1-11 comment), so a lying `/about` corrupts stack-wide version reconciliation.

### 1.7 Audit gate placement (confirmed)

- `npm run audit:prod` = `npm audit --omit=dev` (package.json:25). Wired only into deploy paths: `Makefile:75 audit-prod`, `Makefile:84 pre-deploy`, `Makefile:186 deploy-prod`. **Not** in `make verify` (Makefile:57 `verify: lint depcruise type-check test build`). A fresh CVE in a prod dep is invisible until deploy time.

### 1.8 Build standards / REVIEW.md

- `REVIEW.md` exists (reeve-specific invariants) but encodes **no** factory build-standards (verify-before-delete, adversarial/mutation verification, no-false-completion, honest status, fail-closed local gate, anti-drift). REVIEW.md:45 lists `.github/workflows/` as architecture-sensitive — aspirational; there is no workflow, by the explicit local-only-CI decision (CLAUDE.md "Verification — Local Only, No Remote CI").

---

## 2. Phased plan (each phase ships independently behind `make verify`)

Every phase applies the **build-standards checklist** (Phase 0 codifies it): (a) *verify-before-delete* — never remove a pin/cast/rule without proving the replacement covers it; (b) *adversarial/mutation verification* — prove the gate still FAILS on a known bad input, not just passes on good; (c) *no-false-completion / honest status* — a phase is "done" only when `make verify` is green AND its adversarial check fired; (d) *fail-closed* — if a parity check is inconclusive, the phase does not land.

### Phase 0 — Reproducibility foundation + standards (no version bumps; unblocks all)

Lowest-risk, highest-leverage. Does not bump any dependency major; it locks the current truth so later bumps are measurable.

**Files:**
- `package-lock.json` — regenerate so `@stack/*` resolve over `git+https` (matching package.json), removing the SSH dependency. Likely needs a `.npmrc` directive or `npm config` to force https for github shorthand; verify with a no-SSH `npm ci` in a clean dir.
- `src/web/about.ts` — make it self-truthing: read each `@stack/*` version from the installed `node_modules/@stack/<pkg>/package.json` at module-load (mirror the `readPackageVersion` walk in `src/config/version.ts:15-35`), OR keep the literal but add an enforcing drift test (next item). Recommend **both**: derive from installed metadata AND a test that cross-checks against `package.json` pin refs.
- `tests/unit/about.test.ts` (or a new `tests/unit/about-drift.test.ts`) — assert `body.deps['@stack/aegis']` *equals* the installed aegis version *and* matches the tag/SHA in `package.json:37-39`. This is the "`/about` cannot lie" gate; it must be in the `vitest unit` project so `make verify` runs it.
- `REVIEW.md` — add a "Build Standards" section codifying the six factory standards above + an "Always Check" line: *no floating git refs; dependency majors require a parity/migration note in the PR.*
- `docs/` — short standards doc (e.g. `docs/dependency-standards.md`) recording the tag-vs-SHA decision once Jeremy makes it, the API-version policy, and the LTS-alignment rationale.

**Exit criteria:**
- `npm ci` succeeds in a scratch clone with **no SSH key** (https-only).
- about-drift test is green and FAILS if a pin is hand-edited (adversarial check performed and recorded).
- `make verify` green; `REVIEW.md` standards section merged.

### Phase 1 — Gate-tool uplift (biome 1.9→2, dependency-cruiser 17→18) with parity proof

Done early and in isolation so every later phase is gated by the *new* tools. Riskiest-per-line, so it gets the strictest adversarial verification.

**Files:**
- `biome.json` — run `biome migrate` to v2 schema; update `$schema` (currently `1.9.0`, biome.json:2). Re-prove each rule from §1.5 survives the rename/relocation (v2 moved `organizeImports`→`assist`, reorganized rule groups). Preserve the `src/bin`+`scripts` `noConsoleLog:off` override.
- `package.json:49` `@biomejs/biome ^1.9.0` → `^2`.
- `package.json:52` `dependency-cruiser ^17.4.3` → `^18`.
- `.dependency-cruiser.cjs` — verify v18 keeps `dependencyTypesNot` token semantics, `tsPreCompilationDeps`, `enhancedResolveOptions`, `includeOnly`. No rule text should change; if v18 renames any option, port it 1:1.

**Exit criteria (parity is the whole point):**
- A **rule-parity matrix** in the PR: each biome rule + each depcruise forbidden-rule, old vs new, with a one-line proof.
- **Adversarial proof:** introduce a temporary `console.log` in a non-`bin` file → biome v2 errors; introduce a temporary value-level `agents/ → adapters/` import → depcruise v18 fails. Both reverted; both recorded.
- `make verify` green on the unchanged tree; the two known-bad fixtures still fail the gate.

### Phase 2 — Stack package de-floating + zod/covenant unit

Depends on Jeremy's tag-vs-SHA decision (Open Q1). zod and covenant move together or not at all.

**Files:**
- `package.json:37-39` — replace `#v0.1.1` tag refs with **either** new `#v0.1.2` tags (if cut upstream) **or** explicit `#<full-SHA>` pins. Either way: no floating ref.
- `package.json:46` `zod` — bump to `^4` **only if** the consumed covenant version declares a zod-4 peer; otherwise hold at `^3.23.0` and document the gate in `docs/dependency-standards.md`.
- `package-lock.json` — refresh (https resolution, per Phase 0).
- `src/web/about.ts` + about-drift test — reflect new stack versions (auto if Phase 0 derived from installed metadata).
- zod consumers if zod 4 lands: `src/hypervisor/policy-schema.ts` (Claude-owned). `src/config/env.ts` and `src/observability/baton/taint-client.ts` are **Codex-live** — coordinate, do not edit blind.
- covenant consumers if covenant moves: `src/web/server.ts` (Codex-live), `src/observability/stack-adapters.ts`, `src/observability/baton/{contract,emit,types}.ts` (Codex-live).

**Exit criteria:**
- `grep '#v0.1.1' package.json` returns nothing; no floating refs anywhere.
- zod/covenant either both on 4-compatible or both held on 3 with a written reason (no half-migration).
- `make verify` + integration tests touching covenant (`tests/integration/observability/covenant.test.ts`, `…/alarms.test.ts`) green on real Postgres.

### Phase 3 — Payment-correctness: stripe 17→22

**Files:**
- `package.json:45` `stripe ^17.4.0` → `^22`.
- `src/adapters/payments/stripe-connect.ts:16,24` — revalidate `apiVersion?: Stripe.LatestApiVersion` default `'2025-09-30.clover'` against the new bundled type.
- `src/adapters/payments/stripe-billing.ts:31,177` and `src/adapters/imports/stripe-imports.ts:27,103` — `SDK_API_VERSION = '2025-02-24.acacia'`. **Decision required:** keep the wire API version pinned (deliberate, with an explicit cast and a comment) or move forward. Resolve the existing inconsistency (clover vs acacia across adapters) as part of this — that inconsistency is a latent bug, not just an upgrade artifact.

**Exit criteria:**
- API-version policy written (pinned-and-explicit vs tracking-latest), applied uniformly across all three adapters.
- Stripe contract/integration tests green against the Stripe sandbox (per CLAUDE.md adapter rule + REVIEW.md "Stripe Connect: reeve never holds funds").
- `make verify` green; no implicit `LatestApiVersion` drift (the cast is intentional and documented).

### Phase 4 — Job-queue: pg-boss 10→12 (migration + review)

Highest operational risk: pg-boss manages its own schema/tables; a major bump can require a schema migration and changes the worker API.

**Files:**
- `package.json:42` `pg-boss ^10.4.2` → `^12`.
- `src/jobs/scheduler.ts` — review v11→v12 API deltas at `new PgBoss` (:145), `createQueue` (:88), `boss.work(...)` overloads (:168-409), `boss.schedule(...)` (:434-448), `boss.stop({graceful:true})` (:490). v11+ changed queue creation / job-option shapes.
- Possibly a forward-only migration if pg-boss's schema upgrade isn't auto-run on `start()` in our deploy model (we run migrations via dbmate, not pg-boss auto-DDL — confirm). Use `make migrate-create NAME=...` per CLAUDE.md; plain SQL.
- `tests/integration/` scheduler/job coverage on **real Postgres** (Hard Rule — never mock the DB).

**Exit criteria:**
- pg-boss schema migration applied and verified against a real Postgres container; rollback path is a forward migration.
- Every `boss.*` call-site compiles and runs under v12; scheduler integration test green.
- `make verify` + `make test-integration` green.

### Phase 5 — LLM adapter: @anthropic-ai/sdk 0.91→0.109

Provider IS Anthropic — consult the `claude-api` skill / current SDK docs for the messages API surface rather than relying on memory.

**Files:**
- `package.json:32` `@anthropic-ai/sdk ^0.91.1` → `^0.109`.
- `src/adapters/llm/anthropic.ts` — review `messages.create` arg shape (:58-71: `model`, `max_tokens`, `system`, `tools[].input_schema`), `Anthropic.Tool.InputSchema` type (:66), content-block discrimination (:75-84), `response.usage.{input,output}_tokens` (:90-93), `response.stop_reason` (:89). Single file; the aegis `withResourceBudget` wrapper and `AbortSignal` passthrough must still hold.

**Exit criteria:**
- messages API shape confirmed against the new SDK's types (no `any`, no non-null assertion — biome will enforce).
- anthropic adapter unit + integration green; budget/abort behavior unchanged.
- `make verify` green.

### Phase 6 — Runtime alignment: typescript 5.6/5.9→6 + @types/node

**Files:**
- `package.json:56` `typescript ^5.6.0` → `^6` (decision: TS6 LKG timing — Open Q2).
- `package.json:50` `@types/node ^22` → align to the Node LTS floor `>=20.19.0`. Decision: pin `@types/node` to the *deployed* runtime LTS (20.x if prod runs Node 20; keep 22 if prod runs Node 22) — runtime-LTS-aligned, not blanket-latest.
- `tsconfig.json` / `tsconfig.build.json` — re-validate under TS6: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `isolatedModules`, `verbatimModuleSyntax:false`, `allowImportingTsExtensions` (base true, build flips false). TS6 may surface new strictness; treat new errors as real, fix them (no `@ts-ignore`).

**Exit criteria:**
- `make type-check` + `make build` green under TS6; zero new suppressions.
- `@types/node` pinned to the deployed-runtime LTS with the rationale recorded in `docs/dependency-standards.md`.
- `make verify` green.

### Phase 7 — Gate folding + continuous standards

**Files:**
- `Makefile` — fold `audit:prod` into the local fail-closed gate. **Makefile is Codex-live** → coordinate the hunk (see Codex-coordination). Options: add `audit-prod` to `verify` (Makefile:57), or run it as a separate scheduled job to avoid network-flakiness blocking every push. Recommend: a non-blocking advisory in `verify` + a blocking gate in `pre-deploy` (already present at Makefile:84) + a scheduled audit.
- `REVIEW.md` — finalize standards; resolve the aspirational `.github/workflows/` reference (REVIEW.md:45) against the actual local-only decision.
- `docs/dependency-standards.md` — record the remote-CI trigger criteria once Jeremy decides (Open Q3).

**Exit criteria (and track-level exit):**
- Audit gate runs in `verify` (or on schedule) — a fresh prod CVE is visible before deploy.
- `/about` cannot lie (drift test in `verify`, from Phase 0).
- No floating git refs anywhere (Phase 2).
- Every major bump landed behind `make verify` with a parity/migration note.
- Build standards codified in `REVIEW.md`.

---

## 3. File-level change map (summary)

| File | Phase | Change |
|------|-------|--------|
| `package-lock.json` | 0,2,6 | https resolution for `@stack/*`; refresh per bump |
| `src/web/about.ts` | 0 | derive `@stack/*` versions from installed metadata |
| `tests/unit/about*.test.ts` | 0 | enforce version equality vs installed + pin |
| `REVIEW.md` | 0,7 | factory build-standards section |
| `docs/dependency-standards.md` (new) | 0,2,3,6,7 | decisions + rationale record |
| `biome.json` | 1 | v2 schema migration, rule parity |
| `.dependency-cruiser.cjs` | 1 | v18 option parity (likely no rule changes) |
| `package.json` | 1-6 | the bumps (lines 32,37-39,42,45,46,49,50,52,56) |
| `src/adapters/payments/stripe-{connect,billing}.ts`, `src/adapters/imports/stripe-imports.ts` | 3 | API-version policy |
| `src/jobs/scheduler.ts` (+ migration) | 4 | pg-boss v12 API + schema |
| `src/adapters/llm/anthropic.ts` | 5 | messages API review |
| `tsconfig.json` / `tsconfig.build.json` | 6 | TS6 validation |
| `Makefile` | 7 | fold `audit:prod` (Codex-coordinated) |

---

## 4. Risks

1. **Gate self-weakening (highest).** A biome-2 / depcruise-18 migration that silently drops a rule (rename, relocation, default-off) weakens the architecture and style gate with green CI. Mitigation: the Phase 1 parity matrix + adversarial known-bad fixtures; do Phase 1 *before* any other bump so later phases are gated by the proven-equivalent tools.
2. **Lockfile fix masks an auth problem.** If https resolution of a *private* `@stack/*` repo needs a token, switching from SSH could break Jeremy's box instead. Mitigation: test https `npm ci` in a scratch dir first; if the repos are private, document the `GITHUB_TOKEN`/`.npmrc` requirement rather than assuming public.
3. **Payment-version desync (stripe).** The `as Stripe.LatestApiVersion` casts compile regardless of correctness; a wrong wire API version is a silent money bug, not a type error. Mitigation: Phase 3 sandbox integration tests + an explicit, uniform API-version policy across all three adapters.
4. **pg-boss schema migration in prod.** A v12 schema change applied wrong can drop queued jobs. Mitigation: forward-only dbmate migration verified on a real Postgres container; confirm whether pg-boss auto-DDLs on `start()` in our model before relying on it.
5. **zod 4 half-migration.** Bumping zod without covenant (or vice-versa) breaks the peer contract at runtime with passing unit tests. Mitigation: Phase 2 treats them as one unit; hold both on 3 if covenant has no zod-4 release.
6. **TS6 LKG / @types/node strictness surfacing real but inconvenient errors mid-track.** Mitigation: Phase 6 is last and isolated; new errors are fixed, never suppressed.
7. **Drift test brittleness.** An about-drift test that pins exact strings will (correctly) fail on every legitimate bump — that's the point, but it must be updated *in the same PR* as the bump or it becomes a nuisance that gets `--no-verify`'d. Mitigation: derive `/about` from installed metadata so the test compares two computed values, not a hand-maintained literal.

---

## 5. Dependencies on other tracks

- **Isolation / topology track (kindex `c7e598d3e007`, `687a21071349`).** This track's about-drift and reproducibility work assumes a *single* connection/key context. The endorsed top-tier model is per-tenant **shard + per-tenant key**, with the core kept **shard-agnostic** (the app knows only "the connection string / key for THIS tenant"; topology is a deployment concern). When the shard-topology / registry-per-tenant-scoping work lands, `audit:prod` and the stack-version drift check may need to run **per shard image**, and `/about` may need a shard/tenant dimension. These two — "registry per-tenant scoping" and "topology per-tenant shard" — are the **same unbuilt isolation boundary** seen from two sides; this track must not bake in a single-tenant assumption that fights it.
- **Registry / plugin track (the "future" that LARGELY LANDED).** `registerActionHandler` (`src/jobs/outbound-action.ts:707`), `registerPolicyRule` (`src/hypervisor/policies.ts:176`), `registerRole` (`src/domain/role-catalog.ts:153`), and the plugin manifest→loader→bootstrap subsystem (`src/plugins/{manifest,loader,bootstrap,egress}.ts`) already exist. Any dependency bump that touches the agent/hypervisor/jobs runtime (pg-boss Phase 4, zod Phase 2 via `policy-schema.ts`) must not regress the registry surface; registry work here is gap-closing, not greenfield, so do not re-spec it.
- **Alarms/baton/witness slice (Codex-live).** zod and covenant bumps cross into baton/witness code — see §6.

---

## 6. Codex-coordination

Codex has live, uncommitted work in this checkout. **Do not plan edits to these as if they were clean**; coordinate hunks.

- **`Makefile` (live-modified).** Phase 7 must fold `audit:prod` into `verify` *on top of* Codex's in-flight Makefile changes. Rebase the one-line `verify:` edit (Makefile:57) onto Codex's version; never overwrite. Confirm with Codex which target owns the audit gate.
- **`src/config/env.ts` (live-modified) and `src/observability/baton/taint-client.ts` (untracked, Codex).** Both **import zod**. A zod 3→4 bump (Phase 2) changes their import surface. Claude must not edit these for the zod migration — hand the zod-4 codemod for these two files to Codex, or sequence Phase 2 after Codex's baton slice lands. Claude owns only `src/hypervisor/policy-schema.ts` (the third zod site, not Codex-live).
- **`src/web/server.ts` (live-modified) and `src/observability/baton/{contract,emit,types}.ts`, `src/observability/stack-adapters.ts` (Codex slice).** These **import covenant**. A covenant version move (Phase 2) touches them. Coordinate before bumping covenant.
- **`src/adapters/email/resend.ts`, `ops/scripts/check-prod-env.ts` (live-modified).** Not in this track's bump set; no action, but be aware the working tree is dirty when running `make verify` — a green `verify` here reflects Codex's WIP too, so attribute failures carefully (honest-status standard).
- **Branching.** Per CLAUDE.md, do not commit/push on `main`; branch first. Because the tree is shared with Codex's WIP, each phase should land on its own branch off a clean base, not stacked on Codex's uncommitted changes.

---

## 7. Open questions for Jeremy

1. **Stack pin strategy (blocks Phase 2):** all three upstreams are *ahead of v0.1.1 but untagged*. Cut `v0.1.2` tags upstream and consume those, or SHA-pin reeve to a chosen commit? Cutting tags is cleaner long-term; SHA-pinning is faster and fully reproducible now. (Sub-question: are `aegis`/`covenant`/`witness` public or private? It decides whether the https-lockfile fix needs a token.)
2. **TypeScript 6 timing (Phase 6):** adopt TS6 now, or hold at 5.9 until TS6 is past its first patch (`x.y.1+`)? And: pin `@types/node` to 20.x (matching the `>=20.19` engine floor) or keep 22.x — i.e., what Node LTS does prod actually run?
3. **Remote-CI trigger (Phase 7):** the local-only-CI decision is explicit and sound at one developer. What concrete event flips it — first design-partner audit, first compliance attestation requirement, first external contributor, or a public artifact-verification need? Recording the trigger now means the workflow gets written reflexively when the condition hits, instead of being relitigated.
4. **Audit-gate placement (Phase 7):** `npm audit --omit=dev` in `make verify` (blocks every push, network-dependent, can flake) vs. advisory-in-verify + blocking-in-pre-deploy + scheduled? Recommend the latter; confirm.
5. **Stripe API-version policy (Phase 3):** keep the wire API version explicitly pinned (and fix the current clover-vs-acacia inconsistency to a single chosen version) or track the SDK's `LatestApiVersion`? This is a money-correctness call, not a style call.
