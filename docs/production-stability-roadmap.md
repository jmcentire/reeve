# Reeve Production-Stability Discipline — Full Roadmap

## Goal

A production-stability discipline that makes shipping changes safe to do at any
time, by anyone, without coordination. Twilio-Edge model: 500 downstream teams
shipping freely against 15B req/wk at 99.999% success. Test-design parity — *if
it passes tests, it's almost impossible for sweeping negative effects in
production*. Applied to an AI-assisted workflow where LLM-generated code
introduces more sources of subtle wrongness.

## Stack context

This isn't a Reeve-internal discipline. It's a stack concern. Components:

- **Baton** — circuit orchestration. Pre-wired topologies, smart adapters
  (async reverse proxies w/ health checks, draining, hot-swap), A/B routing,
  canary auto-promotion, self-healing custodian, multi-cluster federation,
  taint analysis, interface validation, service event channel.
- **Sentinel** — production attribution via PACT keys (already in Reeve).
- **Tessera** — hash-chained audit log (already in Reeve).
- **Signet** — capability/credential gating (already in Reeve).
- **Ledger** — field-level data classification (already in Reeve).
- **Chronicler** — event-to-story correlation (already in Reeve).
- **Apprentice** — skill learning service (already in Reeve).
- **Reeve** — the application using all of the above.

The discipline is *Reeve becomes a well-behaved citizen of the stack* — declares
contracts, emits signals, respects timeouts, supports hot-swap, degrades
gracefully when stack components are down.

## Cross-cutting principles

Every slice MUST satisfy:

1. **Forced-failure tests at integration boundaries.** Every slice's test suite
   includes cases where a dependency is forced to fail (timeout, return wrong
   shape, return slow, return null). The slice's behavior under each forced
   failure is asserted explicitly, not implied.
2. **Test-the-test-environment first.** Before running functional tests, a
   preflight check verifies the test environment itself. DB reachable,
   migrations applied, env vars set, fixtures loaded. Failures here produce a
   *different signal* from functional-test failures. A failed preflight blocks
   the deploy pipeline before any signal from broken infra can mislead the
   reader.
3. **Graceful degradation by default.** Hard dependencies are explicit and
   minimized. When a stack component is down, Reeve declares (in code) what
   degraded mode looks like. No assumed-up dependencies.
4. **Pluggable.** Every new pattern registers via the existing pluggable shape
   (registries, plugin manifests, baton.yaml topology entries). No tight
   coupling between Reeve's request path and any single integration.
5. **Locality / blast-radius.** Failures contained at the smallest reasonable
   scope. Plugin failures don't take down agents. Agent failures don't take
   down requests. Request failures don't take down processes. Process
   failures don't take down topologies.

---

## Slice 0 — Deploy-readiness gate

**Problem.** A deploy can proceed today even if the CI/CD environment itself
is broken (test DB unreachable, env vars missing), or a critical stack
component is down (Baton control port unreachable). Either case produces
deploy-time signal that's misleading: tests fail because infra is broken, not
because code is wrong; or the deploy succeeds because tests passed but the
service can't start because Baton isn't there.

**Slice scope.** A `make pre-deploy` target that runs *before* `make verify`,
checking:

- **CI/CD env health.** Test DB reachable, migrations applied, fixtures
  truncatable, env vars present (the same vars `check-prod-env` already
  validates, plus the test-side mirrors).
- **Exemplar stack health (declared dependencies only).** Each declared hard
  dependency is reachable. Soft dependencies are reachable OR Reeve's
  degraded-mode declaration covers them. Output: pass | warn-with-degraded |
  fail.
- **Reeve local state.** Lint clean, type-check clean, no uncommitted changes
  if `--clean-tree` is requested.

Output is structured: `{readiness: 'safe-to-deploy' | 'degraded-only' |
'blocked', signals: [...]}`. The Makefile target exits non-zero on `blocked`,
warns on `degraded-only`, succeeds on `safe-to-deploy`. The deploy pipeline
gates on the exit code. A `--allow-degraded` flag is the explicit override.

**Forced-failure tests:**
- Stop the test DB → preflight fails with a specific signal (`test_db_unreachable`)
- Unset a required env var → preflight fails with `env_missing:NAME`
- Mock Baton control port returning 503 → preflight reports `degraded-only`
  (Reeve can run without Baton; degrades gracefully)
- Mock Sentinel down → preflight reports `degraded-only`

**Files.**
- `ops/scripts/pre-deploy-check.ts` — the runner
- `tests/unit/pre-deploy-check.test.ts` — unit tests on the check logic
- `tests/integration/pre-deploy-check.test.ts` — forced-failure tests against
  real infra
- `Makefile` — new `pre-deploy` target wired before `deploy-staging` / `deploy-prod`

**Dependencies on other slices.** None upstream. Downstream: every other slice
declares its stack-health requirements here.

**Open question.** Should `pre-deploy` run automatically as part of
`deploy-staging` / `deploy-prod`, or as a separate step? Lean automatically
with `--skip-pre-deploy` as the override. The discipline is "no surprise
deploys to broken environments."

---

## Slice 1 — Containment proof harness

**Problem.** Before building a `withResourceBudget` primitive that promises
containment, prove the runtime can deliver. Node's event loop doesn't preempt;
hung sockets stay zombie; child processes hold resources beyond the parent's
control. The primitive's contract is a beautiful lie unless we know which
failures are containable and which aren't.

**Slice scope.** A test harness that exercises realistic failure modes:

| Case | Mechanism | Expected outcome |
|------|-----------|------------------|
| Async hang | `new Promise(() => {})` | abortable via `Promise.race` + `AbortSignal`; no leak |
| Hung HTTP fetch | mock server that delays | `AbortController` releases socket cleanly |
| Hung pg query | `SELECT pg_sleep(60)` | pg query cancellation via `signal` returns connection to pool |
| Synchronous CPU burn | `while(true) {}` | **NOT containable cooperatively**; documents worker_threads requirement |
| Cooperative-only timeout | wrapped function that checks signal | works when fn checks signal; doesn't when it doesn't |
| AbortSignal threading | nested calls | child inherits parent's signal correctly |

Output is a **capability matrix** (markdown doc + test file) that tells slice 2
what semantics `withResourceBudget` can actually promise.

**Forced-failure tests:**
- Every case above is a forced failure. The test suite IS the forced-failure
  ladder. Forced failures are the *primary* assertion.
- A meta-test: `the harness itself fails fast on infrastructure problems` —
  if the mock HTTP server doesn't start, the harness exits with a specific
  signal, doesn't silently return false-pass.

**Files.**
- `tests/integration/observability/containment-runtime.test.ts` — the harness
- `docs/production-stability/containment-capability-matrix.md` — the output
- `scripts/containment-probe.ts` — runnable from CLI for ops rehearsals

**Dependencies on other slices.** None. Foundational.

---

## Slice 2 — `withResourceBudget` primitive (shaped by slice 1's matrix)

**Problem.** Reeve has many blocking calls (LLM invocations, event-log
appends, DB queries, plugin handlers) without declared containment contracts.
A bad plugin hangs a request; a slow LLM call backs up the whole receptionist
loop; a slow event-log append cascades.

**Slice scope.** A primitive — `withResourceBudget({ timeoutMs, fallback,
tags }, fn)` — that wraps every blocking call. Honest semantics per slice 1's
matrix:

- For containable cases: returns the wrapped fn's value, OR the fallback's
  value if budget exhausted, OR rethrows the fallback's error. Type-system
  enforces fallback returns same shape as success.
- For uncontainable cases (CPU burn): documented; recommends worker_threads;
  primitive doesn't lie about being able to kill them.
- Per-call telemetry tags propagate to logger + Sentinel.

Plus registry-level enforcement: every pluggable registry (`registerActionHandler`,
`registerPolicyRule`, `registerInboundClassifier`, plugin-manifest loader,
role catalog, notification publishers) requires the registered entity to
declare its budget at registration time. Loader rejects entities without
budgets.

Plus a lint rule: AST check flagging direct calls to `AnthropicTransport.run`,
`emitEventIn`, `client.query`, etc., that aren't wrapped in
`withResourceBudget`.

**Forced-failure tests:**
- Wrap a known-hung function → fallback fires within budget
- Fallback itself throws → primitive's *own* failure mode (declared, logged,
  parent observes the original budget exhaustion + fallback failure)
- Nested budgets → child timeout doesn't override parent's tighter budget
- Tags propagate through async stack to Sentinel + logger
- Registry-load: a plugin without declared budget is rejected with a clear error
- Lint rule: a PR with a bare `client.query()` outside a budget wrapper fails CI

**Files.**
- `src/observability/budgets/with-resource-budget.ts`
- `src/observability/budgets/budget-types.ts`
- `tests/unit/with-resource-budget.test.ts`
- `tests/integration/with-resource-budget.test.ts` (real-pg cancellation)
- Lint rule: extend `biome.json` or add a custom check
- Registry edits: each registry adds budget declaration to its register fn

**Dependencies.** Slice 1's capability matrix.

---

## Slice 3 — Baton control-port event emission with WAL fallback

**Problem.** Reeve needs to emit structured events to Baton's adapter control
API for canary auto-promotion + self-healing decisions. Naive HTTP POST
introduces a new failure surface (Baton unreachable, slow, returning 5xx).
Sim's diagnostic: *"You've got an event channel that reports failures, but
the event channel itself is a failure surface."*

**Slice scope.** An event-emission client wrapped in `withResourceBudget` (slice 2),
with a write-ahead-log fallback:

- Synchronous request path NEVER blocks > N ms on Baton.
- On Baton timeout/error: write to a local `baton_outbound_wal` table.
- A background reconciler (pg-boss cron) drains the WAL when Baton returns.
- Reeve's degraded-mode declaration: events lag behind by up to T minutes
  when Baton is down; functional behavior unchanged; canary semantics
  paused (declared, not silent).

Defines the **failure semantics of Baton itself**: Reeve runs with Baton
unreachable; canary promotions are paused (declared in code as soft-blocked);
deploys fall back to all-or-nothing if degraded-only mode is invoked.

**Forced-failure tests:**
- Baton control port returns 503 → events written to WAL; reconciler drains
  on recovery
- Baton control port hangs → `withResourceBudget` fallback fires; events to WAL
- WAL table grows beyond N rows → alarm fires (slice 6); reconciler-stuck signal
- Reconciler crashes mid-drain → next cycle resumes from WAL cursor
- Baton returns malformed response → event marked as `delivered_unverified`
  with reason; alarm fires

**Files.**
- `src/observability/baton/control-port-client.ts`
- `src/observability/baton/wal.ts`
- `src/jobs/baton-wal-reconciler.ts`
- New migration: `baton_outbound_wal` table
- Tests at the appropriate tiers
- **Modify `~/Code/baton`** if needed: control-port spec must support Reeve's
  event shape; document the contract in `~/Code/baton/contracts/reeve.md`

**Dependencies.** Slice 2's `withResourceBudget`.

---

## Slice 4 — Contract declarations + violation semantics

**Problem.** OpenAPI schemas alone don't say what happens when runtime output
diverges from contract. Strict reject? Strip extra fields? Log-and-continue?
The wrong default surprise-corrupts data (strict reject in prod) or silently
masks bugs (log-and-continue everywhere).

**Slice scope.** OpenAPI / JSON Schema declarations for:

- Every HTTP endpoint (action types, payloads, response shapes)
- The Baton control-port event shape (slice 3's contract)
- Every plugin's manifest contract

Plus a per-environment violation policy:

- `dev` / `test`: strict-reject. Every divergence is a test failure.
- `staging`: strict-reject for ingress (we trust ourselves); log-and-emit
  alarm for egress (vendor APIs may drift).
- `prod`: strict-reject for ingress; log-and-emit alarm for egress;
  emergency-override flag to flip to log-and-continue if a vendor breaks
  things mid-incident (auditable, bounded).

**Forced-failure tests:**
- Inject a malformed payload into the receptionist's createAction → action
  rejected with a contract-violation event
- Drift a vendor's response shape → ingress test fails; egress in prod logs
  + alarms but doesn't crash
- Plugin manifest with undeclared field → loader rejects with clear error

**Files.**
- `docs/production-stability/contracts/` — OpenAPI + JSON Schema
- `src/contracts/validate.ts` — runtime validator + violation handler
- `src/contracts/policy.ts` — per-env violation policy
- Tests + integration with each declared contract

**Dependencies.** Slices 2 + 3.

---

## Slice 5 — Threshold declarations for Baton canary gating

**Problem.** Baton's canary auto-promotion needs error-rate + latency
thresholds. Baton's defaults don't know what "slow" means for an LLM-backed
agent (P99 latency 8s is normal for receptionist; 8s for a CRUD endpoint is
broken). Without Reeve-declared thresholds, canary promotions are guessing.

**Slice scope.** A pluggable registry of canary thresholds, declared per
endpoint or per agent role:

- Error rate threshold (e.g., `receptionist.send_email_reply`: <2% error rate
  over 5 min dwell window for promotion)
- P99 latency threshold (per endpoint)
- Baton consumes via control-port (slice 3)
- Registry shape is the standard Reeve pattern: registerCanaryThreshold(...)

**Forced-failure tests:**
- A canary that exceeds error-rate threshold → Baton rolls back; Reeve
  observes the rollback signal and emits `canary_rolled_back` event
- A canary at the boundary (1.99% error rate) → promoted; Reeve records the
  promotion event in the audit chain

**Files.**
- `src/canary/thresholds.ts` (registry)
- `src/canary/declarations.ts` (per-endpoint thresholds)
- Integration with slice 3's control-port emitter
- Tests

**Dependencies.** Slices 2 + 3 + 4.

---

## Slice 6 — Alarm-as-code primitive

**Problem.** Some failure modes aren't catchable by Baton's canary logic
because they manifest in steady state, not on deploy (audit-chain integrity
break, ship-failure burst on a stable tenant, inbound-classifier high-risk
burst). Need declarative alarms with automated response handlers.

**Slice scope.** The original elegant abstraction, now correctly sixth.
Pluggable registry where each alarm declares: signal source, threshold
predicate, response handler, escalation. Consumes slice 3's event channel.
Response handlers POST to Baton control port (wrapped in slice 2's budget).

**Forced-failure tests:**
- Trip the audit-chain alarm by manually corrupting a `this_hash` row →
  alarm fires within next cycle, response handler executes
- A response handler that itself fails → alarm marked `response_failed`,
  escalation handler invoked
- Cooldown windows respected
- Slow signal-source query → wrapped in budget (slice 2); alarm marked
  `signal_unavailable` with reason

**Files.** As per the Plan agent's earlier design (registry, runner, handlers,
declarations), plus integration with slice 3's event channel.

**Dependencies.** Slices 2 + 3 + (optionally 4 + 5).

---

## Slice 7 — Taint analysis integration

**Problem.** TCPA / HIPAA / cross-tenant invariants are enforced at Reeve's
RLS + compliance plugin layer, but only at the request scope. Topology-level
invariants ("HIPAA data must never cross from tenant A's adapter to tenant B's
adapter") aren't enforced.

**Slice scope.** Reeve seeds canary data with traceable fingerprints in test
harnesses (and optionally in prod synthetic-traffic tests). Baton's taint
analysis catches data crossing boundaries it shouldn't. Integration is mostly
declaration: tag fields with classification, emit fingerprints in test data,
let Baton enforce.

**Forced-failure tests:**
- Tainted PII synthesized in tenant A's request flow → if any boundary
  crosses to tenant B's adapter, Baton's taint analysis catches; Reeve
  observes the alarm, ticket is opened, deploy gate flips to `blocked`
- HIPAA-classified field appears in a non-HIPAA-component's egress → caught
- Cross-tenant lateral movement attempt → caught at adapter, not at Reeve's
  RLS (defense in depth, two layers)

**Files.**
- `src/contracts/taint.ts` (fingerprint emission)
- Test harnesses extended with synthetic-PII seeding
- **Modify `~/Code/baton`** as needed: taint-analysis spec must understand
  Reeve's classifications; document in baton's contracts

**Dependencies.** Slices 2 + 3 + 4.

---

## Slice 8 — Smoke tests via Baton adapter health checks

**Problem.** Reeve has tests that pass against the local DB; production has
no smoke-test layer that runs *against the deployed environment* to verify
the basics work end-to-end.

**Slice scope.** Baton's adapter already does health-check polling. Reeve
defines a small set of smoke endpoints (`/smoke/receptionist-can-draft`,
`/smoke/audit-chain-intact`, etc.) that Baton's adapter exercises on each
deploy. Smoke is a Reeve-declared health-check shape consumed by Baton's
existing health-check loop.

**Forced-failure tests:**
- Smoke endpoint times out → Baton's adapter marks the node unhealthy; canary
  rollback fires (slice 5)
- Smoke endpoint returns 200 with broken body shape → contract-violation
  caught (slice 4)
- A deployed Reeve that can't reach Anthropic → `/smoke/receptionist-can-draft`
  returns 503; deploy doesn't promote past canary

**Files.**
- `src/web/smoke/*.ts` — smoke endpoint handlers
- baton.yaml entry for Reeve's smoke schedule
- Tests

**Dependencies.** Slices 0 (deploy-readiness), 4 (contracts).

---

## Dependency graph

```
              ┌──────────────┐
              │   Slice 0    │  Deploy-readiness gate
              │ (foundation) │
              └──────┬───────┘
                     │ (orthogonal; runs every deploy)
                     ▼
              ┌──────────────┐
              │   Slice 1    │  Containment proof
              └──────┬───────┘
                     │
                     ▼
              ┌──────────────┐
              │   Slice 2    │  withResourceBudget
              └──────┬───────┘
                     │
        ┌────────────┴────────────┐
        ▼                         ▼
┌──────────────┐          ┌──────────────┐
│   Slice 3    │          │   Slice 4    │  Contracts
│  Baton WAL   │          │              │
└──────┬───────┘          └──────┬───────┘
       │                          │
       └────────────┬─────────────┘
                    ▼
            ┌──────────────┐
            │   Slice 5    │  Canary thresholds
            └──────┬───────┘
                   │
       ┌───────────┴───────────┐
       ▼                       ▼
┌──────────────┐        ┌──────────────┐
│   Slice 6    │        │   Slice 7    │  Taint
│  Alarms      │        │              │
└──────────────┘        └──────────────┘

      ┌──────────────┐
      │   Slice 8    │  Smoke (depends on 0 + 4)
      └──────────────┘
```

## Stack-modification authorization

User has authorized modifying components of the exemplar stack (baton, etc.)
to help manifest these patterns most holistically. Anticipated touch-points:

- **Baton** — slice 3 (control-port event spec for Reeve), slice 5 (threshold
  consumption format), slice 7 (taint analysis classifications), slice 8
  (adapter health-check format for Reeve)
- **Sentinel** — slice 2 (budget-tag propagation), slice 6 (alarm-fired event
  attribution)
- **Tessera** — slice 6 (alarm-fired events in audit chain)
- **Ledger** — slice 4 (per-environment violation policy lookup), slice 7
  (classification-driven taint)

Modifications to non-Reeve components MUST be:
1. Backwards-compatible with existing Reeve usage
2. Documented in the relevant component's `contracts/` directory
3. Tested in that component's own test suite, not just Reeve's

## Open questions

1. Slice 0's `--allow-degraded` flag — when is it correct to use? Document
   the policy.
2. Slice 3's WAL retention policy — how long do un-drained events persist
   before a hard-block on the deploy gate? Default 24 hours.
3. Slice 5's threshold format — Reeve registers them at startup, but who
   updates them when SLOs change? Is there a feedback loop from observed
   production data → updated thresholds?
4. Slice 7's PII fingerprints in production — fingerprinted synthetic data
   in prod is high-leverage but cost-intensive. When?

## Build order

Slices land in numerical order. Each slice's commit + deploy goes through
the prior slices' gates (so slice 4 ships through slice 0's pre-deploy
gate, slice 2's budget primitive, and slice 3's WAL fallback). The first
session is slice 0 + slice 1; subsequent sessions are slice 2, then 3, etc.

## Authoring credit

This roadmap synthesizes 4 rounds of simulacrum-driven adversarial review
against initial designs that were repeatedly too elegant for the runtime
they were aimed at. The final ordering is the simulacrum's reorder + the
operator's deploy-readiness-gate addition + the stack-aware framing
(Baton + Sentinel + Tessera + Signet + Ledger + Chronicler + Apprentice).
