# Reeve — Development Procedure

> How we build reeve. This is the reeve-specific adaptation of the production-grade
> build procedure: the pipeline, the non-negotiables, the division of labor, and the
> falsifiable Definition of DONE. `CLAUDE.md` is the coding manual (style, module rules,
> identity); this document is the *process* — the order of operations from a bounded ask
> to an accepted slice. The design docs in `docs/` remain canonical for *what* reeve is.

Two premises govern everything below.

1. **The default failure mode of any process — human or agent — is premature, unverified
   confidence.** A "done" is a hypothesis, never evidence. We refuse the hypothesis until
   it has survived an attempt to refute it.
2. **DONE is live-verified, not self-attested.** A local suite passing is *necessary, not
   sufficient*. The only thing that catches "green locally, 500s in prod" is exercising the
   real running system across its real boundaries. No model, person, or test log clears the
   gate on its own say-so.

---

## Production Minimalism

Production-ready means the *smallest* system that still makes failure observable,
diagnosable, reversible, and auditable — not "more layers." Before adding code, a
dependency, a service, a wrapper, a queue, or an extension point, stop at the first rung
that holds: does it need to exist; does the stdlib/platform/an installed dep already solve
it; can the correct behavior be expressed more directly. Only then write custom code.

This is **not** license to cut controls. Never simplify away trust-boundary validation
(tenant isolation, webhook signature checks), the hypervisor gate, auditability, rollback,
migration safety, or the live-verified DONE gate — those are the structure that makes
failure recoverable. What you cut is *ceremony*: wrapper-only layers, speculative config,
one-implementation interfaces (see the "do not pre-build the registry refactor" rule in
`CLAUDE.md`). Every intentional shortcut names its **ceiling**, the **trigger** that says
the limit is real, and the **upgrade path**.

---

## The Seven Non-Negotiables → Reeve's Concrete Controls

Every slice enforces all seven, in its own domain, on every change.

| # | Non-negotiable | Reeve control | Enforcing artifact | Failure behavior |
|---|---|---|---|---|
| 1 | **Fail closed on hazards** (authz, identity, data integrity, irreversible effects) | RLS `USING`+`WITH CHECK` referencing `app_current_tenant_id()`; Signet preflight deny-by-default (`unknown` action type → DENY) | `db/migrations/*_rls_*`, `src/persistence/tenant-context.ts` (`withTenant`), `src/signet/capabilities.ts`, `src/signet/stub.ts` | Query with no tenant context or a non-numeric/unclassified payload denies; no rows, no ship |
| 2 | **Single authoritative owner per fact** | Postgres is the sole business authority; each business fact has one owning table + tenant; mutation commits atomically with its event | `db/schema.sql`, `src/persistence/`, append-only `events` | A write and its audit event share one transaction; no side-channel writers |
| 3 | **Least privilege** | Deny-by-default capability map; per-action credential scoping; a fix never widens a grant | `src/signet/capabilities.ts` (`NO_CAPABILITY_ACTION_TYPES`, `CAPABILITY_MAP`), OAuth refresh-token preflight | Missing/expired credential without refresh token → DENY |
| 4 | **Full auditability** | Append-only event log; grant-level enforcement (app role has no `UPDATE`/`DELETE` on `events`); grant-level page-delivery/taint receipts | `events` migration + `REVOKE`, `db/migrations/*_alarm_page_delivery.sql`, `*_baton_taint_violations.sql`, meta-guard tests | An `UPDATE events` from the app role errors at the DB |
| 5 | **No silent failure** | Typed errors, no bare catches, structured logger only; no `console.log`; environment/dependency asserted before use | `src/observability/logger.ts`, Biome, `make preflight`, `check-prod-env.ts` | Missing dependency/config refuses to start (exit 2/3), never a silent no-op |
| 6 | **Honesty in docs & self-reports** | Nothing marked implemented that is partial; every control cites its enforcing artifact; release claims cite receipts | `ops/release-evidence.json`, `make check-release-evidence` / `check-enterprise-evidence`, kindex decisions | An enterprise-maturity claim with no matching receipt fails the check |
| 7 | **Live-verified, not self-attested** | Hypervisor ship-time re-decision; real-Postgres integration; live staging/prod schema parity + evidence receipts before deploy | `src/hypervisor/`, `make test-integration`, `check-staging-schema` / `check-prod-schema` | A change is not "done" until it runs against a live instance and the receipts bind to the deployed commit |

The **hypervisor** is reeve's central runtime gate: every agent-proposed action is
classified `routine | standard | sensitive | restricted` and dispositioned
`ship | queue | reject`. In Phase 1 every action queues for human review; auto-ship (when
enabled) still re-runs `decideWithPolicies` at ship time and requires `kind === 'ship'`.
The agent prompt is a *planner, never an enforcer* — constraints live in the DB, in Signet
policy, and in the hypervisor, not in prompt text.

---

## Division of Labor (Reeve Authority Contract)

Humans author architectural intent and sequence dependencies. The build process conforms
to that architecture, may *critique* it, and may **not** change it. A defect that can only
be fixed by changing the architecture stops being an implementation slice and becomes a
human-authored redesign.

- **Jeremy** — owns product direction, acceptance, and tie-break/adjudication. Selects what
  gets built and accepts (or rejects) every merged slice. Architecture changes are his call.
- **Codex** — owns coordination and sequencing: Kindex task state, reminders, cross-agent
  verification, and shared progress reporting. Codex is the coordination substrate.
- **Claude** — does **bounded, isolated implementation or critique slices only**, in its own
  clone/worktree. Claude **never self-selects a slice** and **never self-merges**. Claude
  cannot own shared task state; its internal task tools are scratchpads that must not block
  progress. If Kindex state and Claude's local view conflict, Claude surfaces the conflict
  in the canonical coord thread — Jeremy adjudicates, Codex updates Kindex, Claude continues.

Control ownership follows category. Every control is recorded with intent, scope,
enforcement mechanism (and whether automated), failure behavior, the tests that verify it,
its owner, and its review trigger:

| Category | Examples in reeve | Treatment |
|---|---|---|
| **Deterministic preventive** | Module-boundary/no-cycle rules; RLS fail-closed; no secrets in source; append-only `events` grant | Automated, **block** (`make depcruise`, meta-guard tests, pre-push hook) |
| **Deterministic detective** | Schema-parity drift, missing release receipt, stale generated ledger files | Automated, **report/block** (`check-*-schema`, `check-release-evidence`, `ledger-publish-dry-run`) |
| **Evidence-assisted judgment** | Architectural coherence, acceptable coupling, adequate failure behavior of a new adapter | Process gathers evidence; **Jeremy decides** (adversarial review package) |
| **Primarily human judgment** | Product utility, review-class assignment for a new action type, business trade-offs | **Jeremy decides**, rationale recorded in an ADR/kindex decision |
| **Runtime empirical** | Per-tenant cost caps, alarm page delivery, taint violations, containment probes | Observed continuously (`src/alarms/`, `containment-probe`), enforced where thresholds are meaningful |

---

## The Pipeline

The spine, adapted to reeve. Executed in order; each stage produces the inputs the next
depends on. Skipping a stage means a later stage runs on assumptions instead of artifacts.

```
ASK (bounded slice, assigned — never self-selected)
  │
  ▼
[1] Register/Normalize ── casual ask → precise technical scope; name the bounded surface
  │
[2] Constrain ────────── hard vs. soft constraints, trust boundaries, the affected
  │                       principals/tables/actions; which non-negotiables this slice touches
  │
[3] Preflight ────────── `make preflight` (env sane) + a Plan B that keeps ALL hard controls
  │                       if the full slice can't land
  │
[4] Plan-only contracts  interface/type contracts + DB schema (schema IS a contract);
  │   (design first)      fail-closed error cases; ADR for any non-obvious trade-off
  │
[5] Implement ────────── real code against the contracts (no stubs on the happy path);
  │                       typed errors, structured logging, in-transaction audit, server-side
  │                       validation, tenant context on every business query
  │
[6] Adversarial review ─ attack the change from hostile perspectives; Critical/High BLOCK.
  │                       Consequential surfaces (RLS, capability map, migrations, money,
  │                       the hypervisor itself) draw mandatory review regardless of diff size
  │
[7] Self-deception skeptic  attack the DONE claim and every "N/A"/"tested"; fix the WORK,
  │                          not the wording. Validate the slice against kindex DECISIONS
  │                          (architecture/corrections), not just code + tests
  │
[8] Knowledge capture ── kindex: decisions, constraints, watches, follow-ups (search before
  │   (throughout)        add; link related nodes). The graph is the canonical store for what
  │                       is not in code or git
  │
[9] Deploy + live gate ─ staging → prod by explicit command; schema parity + release-evidence
  │                       receipts bound to the deployed commit; forward-only rollback
  │
[10] Verify ──────────── static gates (`make verify`) + real-Postgres integration + live
                         end-to-end → the __DONE__ gate
```

**Depth keys on oracle adequacy, not diff size.** The question is whether the test suite
comprehends the surfaces the change disturbs (including side effects), not how many lines
moved. A large change against a complete oracle is safe; a one-line change to an RLS policy
is not. Agents take the large, well-specified, loud-when-wrong work; the small, subtle work
where correctness depends on implications no test encodes stays with Jeremy.

---

## How a Slice Is Delivered End-to-End

1. **Bounded scope.** Codex assigns a slice with an explicit surface. Claude does not widen
   it; scope creep is a Plan-B or a new slice, not a silent expansion.
2. **Isolated worktree off `main`.** Work happens in a dedicated git worktree/clone
   (`~/Code/reeve-wt/<slice>`), never directly on the shared `main` checkout, so live work by
   other agents is never disturbed.
3. **Implement against contracts.** Follow `CLAUDE.md` hard rules: no vendor SDKs in
   `domain/`, tenant context on every business query, constraints in DB/Signet not prompts,
   stateless agents, append-only events, `.ts` import extensions, strict TS with
   `noUncheckedIndexedAccess`, no `any`, no non-null assertions.
4. **`make verify`** — the hard gate: `lint` + `depcruise` + `type-check` + `test` + `build`.
   **When the slice touches `persistence/`, `adapters/`, `web/`, or webhooks, run
   `make test-integration` (and `test-e2e`) against real Postgres** — never mock the DB.
5. **Adversarial review + self-deception pass.** Critical/High findings block. Re-derive
   every cited fact; prove the negative.
6. **Kindex records.** Capture the decision, any new constraint/watch, and open follow-ups;
   link them to related nodes.
7. **PR, then Jeremy accepts.** Claude opens the PR (`gh` account `jmcentire`, commits as
   `Jeremy McEntire <jandrewmcentire@gmail.com>`, Claude co-author line per `CLAUDE.md`).
   Claude does **not** self-merge. Jeremy accepts.

---

## Verification — Local Only, No Remote CI (by decision)

Reeve has **no** GitHub Actions workflow and no remote CI provider. This is a deliberate
choice for a one-developer project: paid CI minutes for a private repo are theater at this
scale. The workflow file gets written when the team grows or external attestation is
required — until then it is a velocity tax with no payoff.

Verification is enforced as a **git pre-push hook** (`.githooks/pre-push`; wired once via
`make hooks-install`):

- **Hard gate — always:** `make verify` = `lint` (Biome) + `depcruise` (module-boundary +
  no-runtime-cycle, `.dependency-cruiser.cjs`) + `type-check` + `test` (unit) + `build`.
  Any failure aborts the push.
- **Soft gate — when Postgres is reachable:** `make test-integration` + `test-e2e` run
  automatically. If no Postgres responds they are **loudly skipped with a warning** — never
  a silent pass — and the developer *must* run them before merging any change that touches
  persistence, adapters, web, or webhooks.
- **Bypass:** `git push --no-verify`, only when intentional (e.g., a docs-only change already
  verified another way).

**Meta-guard tests** verify that the guards themselves work: `rls-meta-guard` scans *every*
tenant-table policy for a fail-open `current_setting(..., true)` or any policy not rooted in
`app_current_tenant_id()`; the events grant test proves the app role cannot mutate the log;
the `pg_class` meta-guard confirms `FORCE ROW LEVEL SECURITY`. A guard that can't catch a
planted violation is not a guard.

Deploy path (explicit, never automatic): `make pre-deploy` (preflight + ledger dry-run +
verify + audit) → `check-staging-schema` → `deploy-staging`; production additionally requires
`check-prod-schema` and `check-release-evidence` and `CONFIRM=yes`.

---

## The __DONE__ Gate

A slice is **not done** until every item below is checked *with cited evidence* (a test name,
a `file:line`, a migration, a receipt, a metric). There is no partial pass.

- [ ] Scope matches the assigned slice — no silent widening; any deferral named with ceiling/trigger/upgrade-path.
- [ ] All seven non-negotiables satisfied for every surface touched, each citing its enforcing artifact.
- [ ] Every business-table query runs under `withTenant`; RLS is fail-closed (verified by meta-guard, not by inspection).
- [ ] Every new/changed action type has a review class and a capability classification (never `unknown` by omission).
- [ ] `make verify` green (lint + depcruise + type-check + unit + build).
- [ ] Real-Postgres integration + e2e green when persistence/adapters/web/webhooks touched — no mocked DB.
- [ ] Migrations forward-only, transactional, every business table has `tenant_id` + RLS; `db/schema.sql` regenerated.
- [ ] No stubs/placeholders on the happy path; errors typed and handled; no `console.log`; no `any`/non-null assertions.
- [ ] Server-side validation is authoritative for any form/route. If JS is added it is **progressive enhancement only** — the flow works without it, and any client-side validator merely *mirrors* the server ruleset and is never required to reach a correct decision. (No SPA; Hono JSX + HTMX + Tailwind.)
- [ ] Adversarial + self-deception passes complete; Critical/High findings resolved; slice validated against kindex architecture decisions/corrections.
- [ ] Kindex updated: decision recorded, constraints/watches added, follow-ups linked.
- [ ] Deploy claims (if any) cite release-evidence receipts bound to the deployed commit; honesty check passes.
- [ ] Live-verified against a running instance — not self-attested.

If any box is unchecked, the work is not done. Fix the work, not the wording.

---

## What We Do Not Claim

Honesty in self-reports is non-negotiable (#6). The v0 Signet stub derives its vault key by
SHA-256 of an env secret and materializes plaintext credentials in-process — it is a
documented v0 stub with production-hardening (versioned envelope encryption/KMS or
out-of-process Signet, key rotation, atomic OAuth refresh) tracked as open work, not a
finished control. Reeve is evidence-rich and control-ready at the app layer; it is not
certified, and no release notes should imply otherwise. Partial capabilities are marked
PARTIAL with the specific gap named and a named owner — never rounded up to "done."
