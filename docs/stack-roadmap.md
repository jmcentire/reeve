# Exemplar Stack — Punch List After Reeve Production-Stability Roadmap

**Status:** 13/13 production-stability slices shipped in Reeve. Five
new exemplar-stack components specced (aegis, covenant, vigil, scram,
witness). This doc is the ordered work list across the whole stack.

## Architectural note (read first)

Two stack components are Python (Baton, Ledger), the rest TypeScript.
**aegis, covenant, vigil all need to work for both language worlds.**
Three viable patterns:
1. **Twin implementations** — TS in `~/Code/<name>/ts/`, Python in
   `~/Code/<name>/py/`, shared spec + golden test vectors. Most
   flexible; doubles maintenance.
2. **Single language + adapter** — primary impl in TS; Python
   consumers shell out via subprocess. Simple; high latency on hot path.
3. **Service** — covenant/aegis as HTTP services. Sim already rejected
   this for hot-path validation.

**Recommend (1)** for aegis + covenant (hot path); (1) or (3) for
vigil (off-path). Each component's first task should be locking this
decision.

---

## A. Component extractions (Reeve → standalone repos)

### A1. Extract aegis from Reeve
- `~/Code/aegis/SPEC.md` exists; needs implementation skeleton.
- Source of truth: `reeve/src/observability/aegis/` (working impl, 13
  contract tests).
- Tasks:
  - `cd ~/Code/aegis && git init`; `package.json` for TS;
    `pact.yaml` for the contract spec.
  - Copy + adapt `types.ts`, `errors.ts`, `budget.ts`, `index.ts`.
    Contract identical so Reeve can swap import paths cleanly.
  - Port `tests/integration/observability/aegis.test.ts` and
    `tests/unit/aegis-types.test.ts` as the golden suite.
  - Decide: publish via npm registry (private) or
    `git+ssh://github.com/jmcentire/aegis.git#main` in package.json.
  - Add Python sibling at `~/Code/aegis/py/` matching the
    wire-equivalent contract (Baton's blocking-call path needs aegis
    too — unblocks D1).
  - Lint plugin: a Biome custom rule that flags bare
    `client.query()`, `fetch()`, `Anthropic.messages.create()`
    outside an aegis wrapper.
- Reeve migration (separate task, gated on extraction):
  - Replace `import {...} from '../observability/aegis/index.js'`
    with `import {...} from '@stack/aegis'`.
  - Delete `src/observability/aegis/`.

### A2. Extract covenant from Reeve
- Same pattern as A1. Source of truth: `reeve/src/covenant/`.
- Additional concerns:
  - Schema source format. Reeve uses Zod. Python consumers (Baton,
    Ledger, Sentinel) need an equivalent. Options: JSON Schema as
    wire format with Zod (TS) and pydantic (Python) generating from
    it; or Zod-only (partial coverage).
  - Per-env policy storage — externalize to YAML if Python consumers
    need to read the same policy.
  - `contract_violations` table: belongs in stack-shared DB, or
    covenant exposes a write API.

### A3. Extract vigil (partial implementation in Reeve)
- `~/Code/vigil/SPEC.md` exists. Reeve has slice 6.5 (trace sampling)
  at `src/tracing/` — that's one input source for vigil but NOT vigil
  itself.
- Tasks:
  - Build vigil core: anomaly detection over event streams. Likely
    Python (consumes Baton event channel; Baton is Python).
  - Schema: `anomalies` table.
  - Detection: z-score against rolling baseline per (component, op,
    tenant). V1 simple; document the math.
  - Forensic API: query interface for "show me all anomalies for
    tenant X in the last hour."
  - Reeve emits trace samples already; vigil reads them via query.
  - Operator UI: Reeve's operator dashboard surfaces vigil anomalies.

---

## B. Net-new component implementations

### B1. Build scram — emergency kill-switch
- `~/Code/scram/SPEC.md` exists. Zero implementation anywhere.
- Decide language. Lean Python (sits below all language worlds).
- Tasks:
  - `kill_conditions` registry + table.
  - Predicate evaluation loop (cron-scheduled).
  - Action dispatch: process-exit, rollback-to-checkpoint,
    circuit-break-component, tenant-quarantine, global-readonly.
    Each integrates with Baton (route traffic) + tessera (audit) +
    witness (two-person for non-tenant-scoped).
  - Out-of-band kill switch: `SCRAM_FORCE_READONLY=1` env-var or
    Fly-secret that flips every instance to read-only on boot.
    Independent of the registry.
  - Reeve registers conditions: cross-tenant lateral movement,
    audit-chain integrity break, classification-fail-closed cascade.
  - Two-person rule: for non-automatic actions, require two distinct
    operator sign-offs via witness within a window.

### B2. Build witness — human-in-the-loop coordination
- `~/Code/witness/SPEC.md` exists. Zero standalone implementation;
  Reeve has an operator review queue (related but ad-hoc).
- Likely TypeScript (Reeve's review queue is TS; first consumer).
- Tasks:
  - Schema: `witness_decisions` table (decision_id, kind, input,
    decided_by, decided_at, rationale, output, second_operator).
  - API: `ask(decision)`, `askAsync`, `listOpen(authorizedFor)`,
    `answer(decisionId, operator, answer, rationale)`,
    `requireSecond(decisionId, secondOperator, rationale)`.
  - Two-person rule per `kind` (config, not per-decision).
  - Surface integrations: Reeve operator inbox, PagerDuty, Slack,
    email. Each is a separate consumer; witness doesn't render UI.
  - Audit: every answered decision writes to tessera with full context.
  - Reeve migration: refactor existing operator review queue
    (`flag_for_human_review` action) to use witness underneath.

---

## C. Stack integration gaps

### C1. Baton ↔ Reeve TaintViolation alarm wiring
- [x] Baton exposes `GET /taint` on each authenticated adapter-control server.
  The endpoint drains its in-memory `TaintViolation` buffer.
- [x] Reeve's `HttpBatonTaintClient` reads that endpoint, records each raw
  response in `baton_taint_drains` and each violation in
  `baton_taint_violations`, then evaluates a local five-minute window.
- [x] `stack.taint_violation_observed` pages on any nonzero count through
  the durable Witness/operator-page path.
- [x] Staging/production startup and `check-prod-env` reject a missing
  `BATON_REEVE_CONTROL_URL` or `BATON_REEVE_CONTROL_API_KEY`.
- [ ] A real staging canary injection and acknowledged page receipt remain
  external deployment evidence; do not treat the local integration tests as
  proof that a deployed Baton adapter is wired.

### C2. `make ledger-publish` automation
- Today: Reeve operator manually copies `ledger-schemas/*.yaml` →
  `~/Code/ledger/.ledger/registry/reeve_main/`.
- Tasks:
  - Add `make ledger-publish` to Reeve's Makefile. Either rsync into
    Ledger's registry path, OR POST via Ledger's HTTP API.
  - Validate via `ledger schema validate` on receiving side; fail the
    make target on conflict.
  - Run `ledger export --format baton --component reeve` and write
    output to `~/Code/baton/configs/reeve-egress.yaml`.
  - CI gate: `make ledger-publish --dry-run` runs in pre-deploy;
    fails if Reeve's `ledger-schemas/` differs from Ledger's registry.

### C3. Baton config wiring for Reeve smoke endpoints + canary thresholds
- Reeve emits canary thresholds at startup (slice 5) and exposes
  smoke endpoints (slice 8). Baton needs config to consume both.
- Tasks:
  - Edit `~/Code/baton/baton.yaml` per
    `reeve/docs/production-stability/baton-smoke-config.md`.
  - Verify Baton's adapter polls the new endpoints.
  - Confirm Baton stores Reeve's canary thresholds when
    `reeve.canary.thresholds.registered` event arrives.

### C4. Stack-shared `component_health` for Reeve to consume neighbor states
- Reeve's slice 0.5 records its OWN observations; can't observe
  Baton's view of the world.
- Tasks:
  - Decide: cross-component shared table OR per-component API
    consumed by neighbors.
  - If shared: extract `component_health` to a stack-level repo;
    Reeve, Baton, Apprentice, Chronicler all write here.
  - If per-component: Reeve queries Baton's `/v1/health` and other
    peers' equivalents on a cron.

---

## D. Cross-stack contracts + integration tests

### D1. Stack-wide end-to-end smoke harness
- Today: each component has its own tests. There's no test that
  exercises a real flow across Reeve → Baton → Sentinel → Tessera.
- Tasks:
  - Create `~/Code/stack-smoke/` (or section of
    `~/Code/baton/tests/integration/`).
  - Bring up all components via docker-compose or shell scripts.
  - Drive a synthetic inbound message through Reeve. Assert: Reeve
    emits to Baton; Baton scans for fingerprints; Sentinel records
    PACT-key attribution; Tessera appends with hash chain;
    slice-0.5 observations land.

### D2. Component-version registry
- No central knowledge of "which version of aegis is reeve running,
  vs which version baton expects." Drift risk.
- Tasks:
  - Each component publishes version + stack-shared dep versions.
  - `/v1/about` endpoint per component returning
    `{ component, version, deps: {...} }`.
  - Stack-level `make stack-versions` scrapes all and reports drift.

### D3. Stack architecture overview doc
- Each component has its own design.md. No single doc explains the
  whole stack.
- Tasks:
  - Create `~/Code/exemplar-stack/README.md` or top-level component map.
  - Diagram the dependency graph.
  - For each component: charter + language + primary consumers.
  - Add the production-stability roadmap as a "discipline" section.

---

## E. Reeve-specific follow-ups

### E1. Reeve migrates to extracted aegis/covenant
- Blocked on A1 + A2.
- Pure import-path rewrite + delete the private module. Tests should
  pass with no behavioral change.

### E2. Reeve's operator review queue migrates to witness
- Blocked on B2.
- Refactor `flag_for_human_review` action to write to
  `witness_decisions`. Operator inbox UI consumes
  `witness.listOpen` instead of querying Reeve's actions table.

### E3. Reeve registers scram conditions
- Blocked on B1.
- Add `src/observability/scram-conditions.ts`:
  - `cross-tenant-lateral-movement`
  - `audit-chain-integrity-break`
  - `emergency-readonly-on-pg-down`

### E4. Reeve registers covenant contracts for every endpoint
- Current: only the Baton egress contract is wired (slice 4 V1).
- Tasks: walk all Hono routes; declare covenant contracts. Pattern at
  `src/observability/baton/contract.ts`. Estimate: ~25 routes.

### E5. Reeve registers canary thresholds for remaining endpoints
- Current: 3 declarations. Many endpoints don't have thresholds.
- Tasks: walk all routes; declare for canary-gated endpoints
  (LLM-touching, money-touching). Pattern at
  `src/canary/declarations.ts`.

---

## Suggested ordering for parallel agents

**Track 1 (architecturally critical, do first):**
- A1 aegis extract → C1 (TaintViolation alarm)
- A2 covenant extract → E4 (Reeve covenant for all endpoints)
- A3 vigil build → query path

**Track 2 (parallelizable):**
- B1 scram build → E3 Reeve scram conditions
- B2 witness build → E2 Reeve review queue migrates

**Track 3 (operational):**
- C2 make ledger-publish
- C3 Baton config wiring
- D1 stack-wide smoke harness
- D3 stack architecture doc

Each track can hand off to a dedicated agent.
