# Reeve Execution Roadmap — Sequencing the 7 Tracks

**Author:** Claude (lead-architect sequencing pass; bounded planning only — no code written, live Codex alarms/baton/witness slice present in this checkout).
**Date:** 2026-06-30.
**Authority frame (kindex `feedback_reeve_authority_contract`):** this roadmap sequences and arbitrates dependencies across the 7 authored plans. Claude does bounded isolated implementation; **Codex coordinates sequencing**; **Jeremy directs and accepts**. This document does not self-select a slice or self-merge.
**Grounding decisions:** `c7e598d3e007` (isolation: per-tenant shard + per-tenant key, shard-agnostic core), `687a21071349` (BIG CORRECTION: the registry has largely landed), `58e0b7637c7b` (shard mapping), `48744fb90feb`/`cc0d60cac354`/`9df1f34e8c1c`/`5db51833fa48` (SEQ11/SEQ12 absorbed into the registry track).

---

## The 7 tracks

| # | Track | Filename | Role in the program |
|---|-------|----------|---------------------|
| T1 | DeepSec Security Remediation (SEQ1–SEQ16) | `01-deepsec-remediation-uplift.md` | The security floor. Mostly SAFE-isolate quick wins; explicitly **hands SEQ11/SEQ12 → T2 and SEQ10/SEQ13 → T3**. |
| T2 | Module-Registry Gap-Closing (Keystone) | `02-module-registry-gap-closing.md` | Closes 7 registry gaps; **absorbs DeepSec SEQ11/SEQ12** as its security spec. Gap 7 (per-tenant scoping) is half of the shared boundary. |
| T3 | Standalone Topology (per-tenant shard + key) | `03-standalone-instance-topology-per-tenant-shard-key.md` | Shard-agnostic core; **absorbs SEQ10/SEQ13**. Per-tenant shard/key is the other half of the shared boundary. |
| T4 | Test Harness + Seed-Data Generation | `04-seed-harness-and-temporal-test-data.md` | Shard-agnostic seed driver through production paths. Single-DB form is independent; shard fan-out rides T3; **is a prerequisite for T6**. |
| T5 | Design-System-as-Policy | `05-design-system-as-policy.md` | Authored (8-phase plan). Feeds T6's module conformance. |
| T6 | Software-Factory Pipeline | `06-software-factory-pipeline.md` | Capstone. Integrates T2 (provably additive-only), T3 (per-tenant catalog/shard), T4 (ephemeral demo substrate), T5 (module style policy). |
| T7 | Standards + Package Uplift | `07-standards-and-package-uplift.md` | **Continuous / cross-cutting.** Phase 0 (lockfile + pinning) lands first; the rest folds into every other track's slices. |

---

## (1) Dependency graph

```mermaid
graph TD
  T7P0["T7 Phase 0<br/>lockfile + pinning"] -->|reproducible make verify| T1
  T7P0 --> T2
  T7P0 --> T3
  T7P0 --> T4

  T1 -->|SEQ11/SEQ12 absorbed| T2
  T1 -->|SEQ10/SEQ13 absorbed| T3

  T2 -. shared boundary: gap7 == shard .-> T3
  T3 -. shared boundary: shard == gap7 .-> T2

  T2 -->|registry provably additive-only| T6
  T3 -->|per-tenant scope + shard catalog| T6
  T4 -->|seeded ephemeral demo substrate| T6
  T5["T5 design-as-policy"] -->|module style conformance| T6

  T3 -->|shard-agnostic core| T4PS["T4 shard fan-out"]
  T7["T7 continuous uplift"] -.folds into.-> T1 & T2 & T3 & T4 & T6
```

**Edge list (authoritative; read this if the diagram does not render):**

- **T7-Phase0 → {T1, T2, T3, T4}** — the lockfile reproducibility defect (`07-standards-and-package-uplift.md` §1.2: `package.json:37-39` git refs resolve to `git+ssh://…` in `package-lock.json:2466/2474/2492`, so `npm ci` fails on any box without a GitHub SSH key) means *every other track's `make verify` gate is non-reproducible until this is fixed*. This is a hard, cheap, first edge.
- **T1 → T2 (partial)** — T1's SEQ11 (hypervisor fail-open / review-class) and SEQ12 (plugin manifest/tier/handler governance) are **absorbed** by T2 as its security spec (`01-deepsec-remediation-uplift.md` BIG CORRECTION; `02-module-registry-gap-closing.md` "absorbs SEQ11/SEQ12"). T1 ships only the standalone fail-closed one-liners; the durable fixes are T2's.
- **T1 → T3 (partial)** — T1's SEQ10 (Telnyx tenant-binding) and SEQ13 (witness cross-tenant leak) are **absorbed** by T3's isolation boundary; their durable fixes must be shard-agnostic and route deliberate cross-tenant reads (the alarm-page witness role) through a separate privileged path, never by weakening a shard/RLS boundary.
- **T2 ⇄ T3 (co-design, not linear)** — T2 gap 7 (per-tenant registry scoping; today every loaded plugin is process-global) and T3 (per-tenant shard + key) are the **same unbuilt boundary** seen from two sides (`02-module-registry-gap-closing.md` "same unbuilt isolation boundary"; `21-…` "Unification"). They are bidirectionally coupled and must converge on one design (see §3).
- **{T2, T3, T4, T5} → T6** — the software factory is the integration point. It needs: registry gaps closed so a module is *provably* additive-only (T2); per-tenant scoping + shard so a module lands on the customer's catalog/shard (T3); a seeded ephemeral demo instance (T4); and a design-system policy modules must satisfy (T5).
- **T3 → T4-shard-fan-out** — T4's single-DB corpus is independent, but its "fan out across per-tenant shards without core changes" promise rides T3's shard-agnostic core.
- **T7-continuous → {all}** — standards/uplift is folded into every slice (gate-tool parity, dep pinning, `/about` self-truthing). It is a constraint on *how* tracks land, not a node they wait on — except the deliberate-major bumps that touch live Codex files (see §4).

**No-edge confirmations (so we don't invent false blockers):**
- T1's standalone slices (SEQ1 priv-esc, SEQ2 SSRF, SEQ3 pool/txn, SEQ4 role gates) depend on **nothing** and block **nothing** — they are the floor and go first.
- T4's single-DB harness depends on **nothing from T3** (it reuses `src/simulation/runner.ts` production functions and the existing wall-clock-relative SQL idiom). Only its shard fan-out waits.
- T5 (once authored) has minimal code coupling and blocks only T6.

---

## (2) Sequenced execution order + justification

**Proposed order under review:** `1 DeepSec → 2 module-registry → 3 standalone-topology → 4 harness+seed → 5 styling-as-policy → 6 software-factory → 7 standards/uplift (continuous)`.

**Verdict: ADOPT, with two adjustments.** (a) T7 is **not** seventh-in-time; its Phase 0 lockfile/pinning fix lands **first** (before T1) and the rest folds continuously into every slice — its "7" is priority-as-a-discrete-track, not chronology. (b) T2 and T3 are **co-design partners**, not strictly serial: T2 leads (its gap-7 design informs the boundary) and T3's behavior-preserving indirection phases run in parallel, but the *shared-boundary build* is a single joint phase, not "finish 2, then start 3."

**One-paragraph justification.** Security floor first because it is mostly SAFE-isolate, touches few Codex files, and you never build features on an unpatched priv-esc/SSRF surface — T1 also *defines* what T2/T3 must durably close by handing them SEQ11/12 and SEQ10/13. The registry track (T2) comes before topology (T3) because the BIG CORRECTION (verified: `registerActionHandler` at `outbound-action.ts:707`, `registerPolicyRule` at `policies.ts:176`, `registerRole` at `role-catalog.ts:153`) means the registry is *already the extension spine*; closing its fail-open authorization gap (`actionCategoryFor` falls to `'work'`, `operator-authority.ts:48`) and its capability-shadowing gap (bare `map.set`, no duplicate guard) is a prerequisite for any per-tenant scoping, and gap 7 is literally one face of the topology boundary, so T2 must front-run it. Topology (T3) lands "indirection first, topology later" — every phase before shard provisioning is behavior-preserving against the single DB — so it can begin in parallel with T2's non-scoping gaps and converge with T2 on the one shared boundary. **Harness (T4) is placed after topology and before factory deliberately:** its single-DB form should *start now in parallel* (it needs nothing from T3), but its shard fan-out must align with T3's shard-agnostic core, and the factory (T6) cannot demo without a seeded corpus — so T4 must *complete* after T3 and *before* T6, which is exactly position 4. Styling-as-policy (T5) is now authored (8 phases: shared shell → static Tailwind build → tokens → id-anchored contracts → contrast gate → restricted write-path → agent directives → CSP); it has low coupling, is startable now, and feeds T6's module conformance, so it slots at 5 without blocking 2–4. The factory (T6) is the capstone that consumes 2+3+4+5. Standards/uplift (T7) is continuous: Phase 0 first to make the gate reproducible, the rest folded into every track, with its deliberate-major bumps (zod/covenant, pg-boss) explicitly deferred to coordinate with the live Codex files they touch.

**Harness placement, stated explicitly (asked for):**
- **Relative to topology (T3):** *parallel-start, after-finish.* The single-DB harness starts immediately alongside T2/T3; its per-shard fan-out is gated on T3's shard-agnostic core landing so the seed driver inherits "the target for THIS tenant" instead of hardcoding one DB.
- **Relative to factory (T6):** *strictly before.* T6's ephemeral demo instance is "seeded with default data" — that data *is* T4's corpus. T6 cannot ship its evaluate-the-demo loop until T4 can seed an instance reproducibly from a fixed master seed.

---

## (3) The single shared isolation boundary — build it once

**The unification (verified in-tree).** Two plans describe what looks like two problems but is one:

- **Registry side (T2 gap 7):** all registries are process-global Maps — `reviewClassOverlay` (`review-classes.ts:126`), `policyRules` (`policies.ts:174`), `actionHandlers` (`outbound-action.ts:705`), `roles` (`role-catalog.ts:151`). Every loaded plugin is active for **all** tenants, fleet-wide. There is no "what does THIS tenant get" resolution.
- **Topology side (T3):** there is one global pool (`getPool()` in `tenant-context.ts:41/75`) and one global key (`deriveKey()` in `signet/stub.ts:41`, no tenant argument). There is no "the connection/key for THIS tenant" resolution.

Both are the **same missing function**: `tenant → what is scoped to this tenant`. Build it **once**, as a single **per-tenant resolution context** fed by **one control-plane tenant directory**:

1. **One control-plane tenant directory** (the hook T3 already needs anyway for `lookupOperatorByEmail` pre-tenant lookup at `operators.ts:151` and `listAllActiveTenants` at `tenants.ts:231`): `tenant_id → { shard connection handle, encryption-key handle, enabled-module/contribution set }`. This is the *only* place that knows topology and scope; it lives on the control plane, off the per-tenant shards.
2. **One per-tenant resolution context** the core asks instead of reaching for globals. Given a `tenantId` it yields **both** (a) the connection + key for that tenant (T3's half) and (b) the *resolved view* of registry contributions enabled for that tenant = first-party-always-on ∪ tenant-enabled-plugin-contributions (T2's half). The core stays **shard-agnostic and scope-agnostic**: it never asks "which shard" or "which global plugins," only "for THIS tenant, what is my connection/key and my enabled contribution set."
3. **T2 supplies the registry half:** the duplicate/namespace guards (gaps 1–6) make a tenant's enabled contribution set collision-free and correctly categorized/authorized *before* scoping is layered on; then gap 7 turns the global Maps into a per-tenant resolved view over the directory's enabled set.
4. **T3 supplies the shard/key half:** route `withTenant`/`withSystem`/`tenantQuery` (`tenant-context.ts:40-93`) and `deriveKey` through the resolver. The **zero-conflict insight holds and is verified**: the 7 direct `getPool()` callers (`stack-health.ts`, `operation-manifest.ts`, `baton-taint-violations.ts`, `alarm-state.ts`, `contract-violations.ts`, `trace-samples.ts`, plus `pool.ts`) are **all control-plane/observability tables, none per-tenant business data** — so re-framing `getPool()` as "the control-plane pool" and changing only the three `withTenant`/`withSystem`/`tenantQuery` entry points touches none of them, and crucially avoids the two that are in the live Codex slice (`alarm-state.ts`, `baton-taint-violations.ts`).
5. **Cross-tenant reads never weaken the boundary.** Admin, analytics, and the *deliberate* alarm-page witness role go through a separate privileged/encrypted read path — this is where **SEQ13 (witness leak)** resolves, and why physical (per-shard) separation that fails *loudly* is chosen over more RLS that fails *silently*.

**Why once, not twice:** if T2 builds per-tenant registry scoping on a global pool and T3 builds per-tenant shards under a global registry, you get two divergent notions of "tenant scope" and a guaranteed leak at the seam. One resolver, one directory, two halves contributed by two tracks in a **single joint phase**.

---

## (4) Startable NOW in isolation · must WAIT · must coordinate with Codex

**The live Codex slice (do not touch without coordination)** — confirmed from working tree: `src/alarms/*` (incl. new `page-operator.ts`, `runtime.ts`), `src/persistence/alarm-state.ts`, `src/persistence/baton-taint-violations.ts`, `src/observability/baton/*` (incl. new `taint-client.ts`), `src/web/operator/witness-inbox.tsx`, `src/jobs/scheduler.ts`, `src/config/env.ts`, `ops/release-evidence.json` + `ops/scripts/check-release-evidence.ts`.

### Startable NOW, in isolation (no dependency, no/low Codex conflict)
- **T7 Phase 0** — lockfile reproducibility fix + dep pinning (`package.json` / `package-lock.json`). Pure build-hygiene, no Codex overlap. **Do this first.**
- **T1 SEQ1 priv-esc** — `src/web/admin/platform-admin.ts`, `src/web/saas/signup.tsx`, `src/web/auth/middleware.ts`, `src/web/auth/flows.ts`. Highest-severity standalone finding; touches zero Codex files. SAFE-isolate.
- **T1 SEQ2 SSRF** — `src/adapters/web-scrape/scraper.ts`, `src/agents/{pricing-bootstrap,operator,onboarder}.ts`, `src/jobs/pricing-bootstrap-from-onboarding.ts`, `src/jobs/inbound-voice.ts`, `src/apprentice/client.ts`, `src/plugins/egress.ts`. SAFE-isolate.
- **T1 SEQ3 pool/txn** and **SEQ4 role gates** — `src/web/auth/middleware.ts`, `src/persistence/external-invoices.ts`, `src/web/operator/customers.tsx`. SAFE-isolate (SEQ3 touches `middleware.ts`/`external-invoices.ts`, *not* the `tenant-context.ts` core routing T3 will change — keep it that way).
- **T2 gaps 1–6** — duplicate/namespace guards (gap 4), `registerEscalationRule` + the `readNumber` fail-open fix (gap 2 / SEQ11, `classifier.ts:32/106`), `registerActionCategory` + fail-**closed** (gap 3, `operator-authority.ts:48`), loader schema+category registration (gap 5, `loader.ts:111-129`), opening the `ActionType` union (gap 1). None of these need T3.
- **T4 single-DB harness skeleton** — `registerSeedGenerator` registry (mirror `registerRole`), masked-field generators off `src/observability/pii-fields.ts`, temporal backdating via the `now() - ($n||' days')::interval` idiom, reusing `src/simulation/runner.ts` production functions. Needs nothing from T3.
- **T5 — authored** (`05-design-system-as-policy.md`, 8 phases: shared shell → static Tailwind build → palette tokens → id-anchored contracts → contrast rule engine in `make verify` → restricted CSS write-path → agent directives → CSP/SRI). Low coupling; startable now.
- **CLAUDE.md "When Adding an Agent Role" rewrite** (see §5) — pure doc, no Codex conflict.

### Must WAIT on a dependency
- **T2 gap 7 (per-tenant registry scoping)** — waits on the joint boundary phase with T3 (§3).
- **T3 shard provisioning + per-tenant key activation** — waits on its own behavior-preserving indirection phases *and* the joint boundary; actual shard topology is the *last* T3 phase by design.
- **T4 per-shard fan-out** — waits on T3's shard-agnostic core.
- **T6 software factory (all of it)** — waits on T2 + T3 + T4 + T5.

### Must COORDINATE with Codex (shares a hot file with the live slice)
- **T7 deliberate-major bumps** — zod 3→4 is gated on covenant *and* imports `src/config/env.ts` + `src/observability/baton/taint-client.ts` (both live Codex files); pg-boss 10→12 edits `src/jobs/scheduler.ts` (Codex-touched). **Defer these majors until the alarms/baton slice merges.**
- **T1 SEQ13 witness leak** — touches `src/web/operator/witness-inbox.tsx` (live). Coordinate or route the durable fix into T3.
- **T1 SEQ10 Telnyx tenant-binding** — provisioning path; check overlap with the alarms/provisioning work before editing.
- **T3 `getPool()` re-framing** — designed to avoid `alarm-state.ts`/`baton-taint-violations.ts` (zero-conflict insight, verified). Still announce it to Codex before the `tenant-context.ts` edit.

---

## (5) CLAUDE.md "When Adding an Agent Role" is STALE — must be updated

The section is **materially false against HEAD** and will mislead any contributor (human or factory). Verified contradictions:

- It says *"There is no `createRole(definition)` shortcut today"* and that the role-registry refactor is future. **Reality:** `RoleDefinition` + `registerRole` exist (`src/domain/role-catalog.ts:134/153`), with a full 7-role catalog and a parity test.
- Step 5 says edit `applyRule` in `policies.ts`. **Reality:** the `applyRule` switch is gone; it is a `policyRules` Map with `registerPolicyRule` (`src/hypervisor/policies.ts:174/176`).
- Step 6 says edit "the same switch" in `outbound-action.ts`. **Reality:** the outbound switch is gone; it is an `actionHandlers` Map with `registerActionHandler` (`src/jobs/outbound-action.ts:705/707`).
- Step 3 says extend the `ActionType` union + `DEFAULT_REVIEW_CLASS`. **Reality:** there is now a `reviewClassOverlay` + `registerActionTypeReviewClass` (`src/hypervisor/review-classes.ts:126/128`) with a fail-safe `UNKNOWN_ACTION_REVIEW_CLASS='sensitive'` (`:117`).
- It promises *"When the registry refactor lands, steps 3-6 collapse to two registration calls."* **That has landed** (BIG CORRECTION, kindex `687a21071349`).

**Action:** rewrite the section to describe the *current* factory path — adding a first-party role/action is `registerRole({...})` + `registerActionHandler` + `registerPolicyRule` + `registerActionTypeReviewClass` — and to name the *remaining* core edits as exactly **T2's open gaps**: the still-closed `ActionType` union (gap 1), `actionCategoryFor`'s closed/fail-open sets (gap 3, `operator-authority.ts:48`), the hardcoded classifier `rules` array (gap 2, `classifier.ts:32`), and the closed `RoleId` union (gap 6, `role-catalog.ts:123`). The doc update should land **with T2** so it tells the truth before and after gap-closing, and it is the same path **T6 productizes**. This is the canonical "validate against kindex decisions, not just code+tests" check (kindex `feedback_validate_against_kindex_decisions`) — the stale doc would otherwise have a factory generating role-add PRs against a switch that no longer exists.

---

## (6) Immediate next 3 concrete actions

1. **Land T7 Phase 0 (lockfile reproducibility + pin) in a branch off `main`.** Fix `package.json:37-39` so `package-lock.json:2466/2474/2492` no longer pins `git+ssh://`, restoring `npm ci` on any box without a GitHub SSH key. This is the cheapest highest-leverage edge: every other track's `make verify` gate is non-reproducible until it lands, and it has zero Codex overlap. (Cite `07-standards-and-package-uplift.md` §1.2.)
2. **Open the T1 security floor: SEQ1 (platform-admin priv-esc) in an isolated git worktree, gated by new tests.** It is the only CRITICAL/HIGH-chain finding that is fully SAFE-isolate (`src/web/admin/platform-admin.ts`, `src/web/saas/signup.tsx`, `src/web/auth/middleware.ts`) and touches no Codex files. Queue SEQ2 (SSRF) and SEQ3/SEQ4 behind it in the same track; formally hand **SEQ11/SEQ12 → T2** and **SEQ10/SEQ13 → T3** so no one double-implements. (Cite `01-deepsec-remediation-uplift.md` SEQ1.)
3. **Write the shared-boundary design note + fix the stale CLAUDE.md role section — both pure-doc, no Codex conflict.** The design note specifies the single per-tenant resolution context + control-plane tenant directory that T2 gap 7 and T3 co-own (§3), and opens a kindex decision linking gap 7 (`687a21071349`) to the shard topology (`c7e598d3e007` / `58e0b7637c7b`) so the convergence point is recorded before either side writes scoping code. Rewriting "When Adding an Agent Role" to match the landed registries (§5) de-risks both T2 and T6. (Cite `02-module-registry-gap-closing.md` gap 7; `03-standalone-instance-topology-per-tenant-shard-key.md` Unification.)

---

## Risks

- **T5→T6 coupling.** T5 (now authored) is the spec for the factory's module-conformance enforcement. **Mitigation:** T6 must not generate UI before T5's Phases 4–6 (contracts + contrast gate + restricted write-path) exist, or it produces un-contracted markup the gate rejects in bulk.
- **T2/T3 seam divergence.** If the two tracks build "tenant scope" independently, the resolver seam leaks. **Mitigation:** the §3 single-resolver design note (action 3) is a hard precondition for any scoping code on either side.
- **Codex hot-file collisions.** T7 majors (env.ts/taint-client.ts/scheduler.ts), SEQ13 (witness-inbox.tsx), and the T3 `tenant-context.ts` edit all sit near the live slice. **Mitigation:** the §4 coordinate-list; defer the deliberate majors until the alarms/baton/witness slice merges.
- **Security-floor scope creep.** T1 is 16 SEQs; treating it as one mega-branch stalls everything. **Mitigation:** one small reviewable branch per SEQ off `main`, each gated by `make verify` + new tests, per T1's own plan.

## Dependencies on other tracks (summary)

T6 ⟵ {T2, T3, T4, T5}. T4-shard-fan-out ⟵ T3. T2 ⇄ T3 (shared boundary). {T1, T2, T3, T4} ⟵ T7-Phase0 (reproducible gate). T1 feeds T2 (SEQ11/12) and T3 (SEQ10/13). T7-continuous constrains the *how* of all tracks.

## Codex-coordination notes (consolidated)

- **Announce before editing** any of: `src/alarms/*`, `src/persistence/alarm-state.ts`, `src/persistence/baton-taint-violations.ts`, `src/observability/baton/*`, `src/web/operator/witness-inbox.tsx`, `src/jobs/scheduler.ts`, `src/config/env.ts`, `ops/release-evidence.json`.
- **Defer** zod/covenant and pg-boss majors (T7) until the live slice merges — they import Codex files.
- **The T3 `getPool()` re-framing is conflict-free by construction** (only `withTenant`/`withSystem`/`tenantQuery` change; the two Codex-owned control-plane tables keep `getPool()` untouched) — but still post intent to Codex first.

## Open questions for Jeremy

1. **T5 authorship + scope:** is design-system-as-policy a real track (and who authors it), or do we fold module-style conformance into T6 directly and drop T5 from the sequence?
2. **Cut-tags vs SHA-pin for `@stack/*`** (T7 §1.1): all three upstreams have unreleased commits past `v0.1.1` but no `v0.1.2` tag. Cut new tags, SHA-pin, or hold at `v0.1.1`? Undecidable from the registry alone — your call.
3. **T2-leads-T3 vs full-parallel:** do you want T2 to front-run the shared boundary (my recommendation), or run both tracks fully in parallel against the §3 design note from day one?
4. **Deliberate-major timing** (T7): bump zod/covenant + pg-boss immediately after the alarms/baton slice merges, or batch all five majors into one reviewed migration window?
5. **CLAUDE.md role-section rewrite:** land it now (it is already false) or hold it until T2 closes gaps 1/2/3/6 so the "remaining core edits" list is also accurate? (I recommend: rewrite now to stop the bleeding, amend when T2 lands.)
