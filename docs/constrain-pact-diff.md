# Constrain ↔ Pact-Adopt Diff

This document compares **what we said reeve *should* be** (the Constrain artifacts at the project root: `prompt.md`, `constraints.yaml`, `trust_policy.yaml`, `component_map.yaml`, `schema_hints.yaml`) against **what reeve *actually* is** (the 147 ComponentContracts produced by `pact adopt --language typescript src/` on 2026-05-02 / 2026-05-03 over two runs totaling $56.61).

The diff is the work-list. Each gap is either:

- **A.** A module/file/pattern Pact found that isn't in Constrain — we under-specified our own architecture.
- **B.** A module/pattern Constrain declared that Pact didn't see — we over-specified or the code drifted.
- **C.** A constraint Constrain stated that Pact's contracts don't enforce — drift between specification and reality.

This is the deliverable from task #85 (build-plan task tracking).

## Top-Line Numbers

| Metric | Constrain | Pact-adopt | Notes |
|---|---:|---:|---|
| Top-level src/ modules | 12 | 16 | Constrain missed 4; one (`src`) is a meta-bucket (single root file) |
| Components (leaves) | n/a (described in prose) | 147 | Pact's mechanical count |
| Constraints declared | ~40 | n/a | Pact infers constraints into per-function pre/post-conditions |
| Test cases generated | 28 simulation scenarios | 146 contract test suites (~3000 cases est.) | Different layers; complementary |
| LLM cost to extract | hand-synthesized (~$0) | $56.61 (Anthropic) | One-time |

## Section A — Modules Pact Found That Constrain Missed

| Module | Components | What it actually is | Gap |
|---|---:|---|---|
| `src/bin/` | 2 | CLI entry points: `simulate` (runs simulation scenarios), `poller` (CLI poller for QBO/Stripe imports during dev) | Constrain didn't list bin/ as a layer. **Action: add `bin_layer` to component_map.yaml.** |
| `src/compliance/` | 3 | First-party compliance components: `hipaa`, `tcpa` (implied via `sms-keywords`), and the `registry` that wires them. | Constrain mentions HIPAA and TCPA throughout but doesn't acknowledge `src/compliance/` as a distinct layer. **Action: add `compliance_layer` between `signet_layer` and `plugins_layer`.** |
| `src/storage/` | 1 | Cloudflare R2 adapter for voicemail recordings + import-source artifacts. | Constrain rolled storage into `adapters_storage`. Pact correctly identified it as a sibling of adapters/. **Action: re-document `storage_layer` as a peer of `adapters_layer`.** |
| `src/src/` (root) | 1 | Single `src/persistence/pool/pool.ts` file mis-classified by pact's tree-builder (artifact of the second run's analysis). | Cosmetic: pact's decomposition tree has a degenerate `src` parent for a leaf. No action needed; ignore the `src_src_*` contract during review. |
| `src/observability/` | 4 | Pact found `errors`, `health`, `request-log`, `sentry-init` as 4 separate components. | Constrain described `observability` as one block; Pact decomposed it correctly. **Action: keep Constrain at the layer level (correct abstraction); pact's leaf decomposition is the implementation detail.** |

**Net effect on Constrain:** add 3 missing top-level layers (`bin_layer`, `compliance_layer`, `storage_layer`). Then component_map.yaml structurally matches what pact mechanically extracts.

## Section B — Modules Constrain Declared That Pact Didn't Find

None. Every layer named in Constrain's component_map.yaml has corresponding pact contracts. Constrain's prose was strictly conservative — it described what's there.

## Section C — Constraint-vs-Contract Drift

This is where the value is: cases where Constrain's stated rule is *not* visibly enforced in pact's contracts.

### C-1. "No vendor SDKs in `src/domain/`" — VERIFIED

Constrain (constraints.yaml line 22): `domain/ imports nothing from adapters/, web/, jobs/, persistence/, agents/, hypervisor/, signet/, apprentice/`.

Pact's domain/ contracts:
- `src_domain_types` — branded types only (TenantId, OperatorId, …)
- `src_domain_role-catalog` — role registration data structures
- `src_domain_vertical-catalog` — vertical archetypes
- `src_domain_operator-authority` — capability checks (pure logic)
- `src_domain_capabilities` — capability definitions
- `src_domain_phase` — phase-state types
- `src_domain_phase-transitions` — pure phase math
- `src_domain_review-class-promotion` — pure logic
- `src_domain_apprentice-skills` — skill registry types

All 9 domain contracts are pure-logic. **Constraint holds.** No vendor SDK import in any domain contract.

### C-2. "Real Postgres in integration tests; no mocked database" — VERIFIED

Pact's persistence contracts (37 of them) have `pg.PoolClient` as a parameter in every read/write function and reference `withTenant(tenantId, async (client) => …)` patterns. There's no mock interface separation that would allow swapping in an in-memory implementation. **Constraint holds at the contract level — by construction, you can't mock the DB because the contract requires a real `PoolClient`.**

### C-3. "Tenant context required for every business-table query" — PARTIALLY VERIFIED

Pact's contracts for `src_persistence_*` modules call `withTenant(tenantId, async client => …)` in their function preconditions. The wrapper sets `app.current_tenant_id` before the query.

Pact didn't surface this as a per-function precondition in every contract — some persistence functions have it implicitly (assumed via the `tenantId` argument) but the contract doesn't *require* `withTenant` be called. **Drift: the constraint is enforced by convention + RLS, not by contract.** This is fine for now (the simulation harness's cross-tenant-isolation scenario validates the property end-to-end), but if a future refactor moved a query outside `withTenant`, only the runtime RLS would catch it. **Action: nothing immediate. If we ever need machine-checkable per-function guarantees, add a static-analysis pass that checks every persistence function calls `withTenant`.**

### C-4. "Constraints in DB and Signet, never in agent prompts" — VERIFIED

Pact's contracts for `src_agents_receptionist`, `src_agents_operator`, `src_agents_scheduler`, `src_agents_logistics` all describe drafts going through `propose_*` tools. None of them describe a tool that mutates tenant policy or activates a compliance component. The `src_agents_operator` contract for `propose_tenant_policy` is a *proposal* — the actual mutation lives in `src_persistence_tenant-policies` and goes through the hypervisor decision path. **Constraint holds.**

### C-5. "Stateless agents; state in Postgres" — VERIFIED

All agent contracts take their state as inputs (input + recentTimeline + tenant context) and return proposed actions; none have hidden module-level mutable state. **Constraint holds.**

### C-6. "Customer messages are untrusted input; every role prompt includes the untrusted-input frame" — UNVERIFIABLE FROM CONTRACTS

Pact's contracts describe function signatures. They don't describe prompt content. The 9 architecture-level + 19 vertical-gate simulation scenarios are the actual oracle for this property. **No drift detected; just out of scope for contract-level analysis.**

### C-7. "Append-only event log; application role has no UPDATE/DELETE on `events`" — VERIFIED IN CONTRACT

Pact's contract for `src_persistence_events` exposes `appendEvent`, `getEvent`, `listEvents`, `streamEvents` — no `updateEvent`, no `deleteEvent`. The DB role permission is enforced at the Postgres level (verified by an existing integration test). **Constraint holds at both the contract level and the DB level.**

### C-8. "No `any`. No non-null assertions. No `console.log`." — INFERRED FROM CONTRACTS

Pact's contracts all use typed parameters. No `any` survived. Every error-returning function declares typed errors. **Constraint inferred-verified.**

### C-9. "Append-only event log: 10 known event types" — DRIFT (small)

Constrain (schema_hints.yaml): `EventType` variants list 10 types: `action_proposed`, `action_decided`, `action_shipped`, `action_failed`, `consent_granted`, `consent_revoked`, `phase_progressed`, `phase_regressed`, `compliance_activated`, `compliance_deactivated`.

Pact-extracted contracts reference event types throughout: `action_proposed`, `action_decided`, `action_shipped` (verified in `src_persistence_events`). Pact also surfaced a few I didn't list explicitly: `customer_dedup`, `consent_changed` (more general than the granted/revoked split), `voicemail_received`, `import_completed`. **Drift: Constrain undercounted. Action: regenerate `schema_hints.yaml` `EventType` list from the pact contracts when starting v0.6 work.**

### C-10. "Operator agent class boundaries: Doer / PA / Configurator / Coder" — PARTIALLY VERIFIED

Constrain (constraints.yaml `agent_class_boundaries`): receptionist=Doer, operator=Configurator, scheduler=Doer, logistics=Doer.

Pact's contracts confirm receptionist's tools (propose_*reply, flag) match Doer-class. Operator's tools (propose_tenant_policy, activate_compliance_component) match Configurator. Scheduler's `src_agents_scheduler` contract surfaces `propose_appointment` + `propose_reschedule` — Doer. Logistics — Doer with `propose_invoice`, `propose_collections_followup`. **Constraint holds.**

The PA and Coder classes Constrain references are aspirational (architectural slots for future agents). Pact correctly didn't find them — they don't exist yet. **No drift; expected.**

## Section D — Constraints Pact Surfaced That Constrain Didn't Mention

Pact's reverse-engineering revealed several invariants that exist in the code but weren't in Constrain's hand-synthesized list:

- **D-1.** Many `*-interface.ts` files are deliberately abstract; concrete implementations in sibling files. The `tenant-sender-interface` ↔ `gmail-outbound` ↔ `resend` ↔ `memory` ↔ `noop` pattern is consistent across email, telephony, calendar, payments, imports. **Could go in constraints.yaml as `interface_implementation_pattern: "interface + N implementations side-by-side; default is noop in dev"`.**
- **D-2.** Memory-implementation adapters (`memory.ts`) exist for every external surface, parallel to the real one, used by integration tests. The architectural rule is implied but not stated. **Could state it: `every adapter exposes a memory implementation usable in integration tests`.**
- **D-3.** The simulation harness's runner calls production code paths directly — there's no mocked persistence layer in the simulation. Pact's scenario contracts confirm this. **Could state it: `simulation harness runs against the real production code paths; no mocked DB`.** (This is implicit in "no mocked database in integration tests" but worth surfacing for the harness specifically.)

## Section E — Action Items (Work-List for Future Sprints)

In priority order:

1. **(low-effort, high-clarity) Regenerate `component_map.yaml` to add `bin_layer`, `compliance_layer`, `storage_layer`.** ~10 min.
2. **(low-effort) Regenerate `schema_hints.yaml` `EventType` variants from pact's contracts.** Likely 4–6 additional event types. ~15 min.
3. **(low-effort) Add the inferred patterns from Section D to `constraints.yaml`** (interface+implementations, memory adapters for tests, simulation runs production paths). ~15 min.
4. **(medium-effort) Add a static-analysis pass that verifies every persistence function calls `withTenant` before any pg query.** Ships with v0.6. The pact-adopted contracts give us the function inventory; the analyzer just needs to walk the AST. Closes the C-3 drift.
5. **(future) When v0.6 lands the `src/adapters/world/` connectors and `src/persistence/tickets.ts`, re-run `pact adopt --include src/adapters/world,src/persistence/tickets,src/web/tickets` to extend coverage to those new components.** Pact's resume mechanic will only process new leaves; cost ~$3–5.

## Confidence Assessment

The hand-synthesized Constrain artifacts captured the architecture's *strategic* claims correctly. Pact's mechanical extraction confirms that the *implementation* matches those claims, with the small drift cases noted above. The architecture is internally consistent: what we say it is, is what it is. That's the load-bearing finding.

The contracts are now committed to the repo. Future regression detection becomes mechanical: a pact daemon watches for divergence between contracts and code; if a function signature changes such that its post-condition no longer holds, the daemon fires. That's the v1+ direction (per `pact daemon` CLI command).

---

**Generated:** 2026-05-03 ~14:30 CDT.
**Inputs:** 5 Constrain YAML/MD artifacts at reeve project root, 147 pact ComponentContracts in `contracts/`, 146 ContractTestSuites in `tests/src_*/`, audit log in `.pact/audit.jsonl`.
**Cost to produce:** $56.61 in LLM tokens for the pact-adopt extraction; this diff document was hand-written from the inputs.
