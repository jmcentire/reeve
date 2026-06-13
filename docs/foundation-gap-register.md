# Reeve Containment-Spine Foundation Audit — Synthesis

**Repo:** `/Users/jmcentire/Code/reeve` · **Commit:** `389d58c` (clean tree) · **Mode:** read-only · **Date:** 2026-06-13

> P0 deliverable. Produced by the foundation governance-stress audit (Codex's 7-dimension
> matrix) and re-verified against the actual code during synthesis (call-site greps, schema
> scans, consumer counts). This is the verified gap list that gates **P1 — make the spine
> real before self-serve opens.** 37 gaps: 8 blockers, 8 high, 4 medium, 2 low.

---

## Verdict: NOT READY for self-serve

The containment spine has the **right primitives** but they are **not load-bearing**. Reeve built good machinery — a hash chain, FORCE-RLS isolation, a ship-time policy re-check, an operation_manifest, a durable system_mode state machine — and then, on the actual danger paths, either (a) never wired them in, or (b) replaced the gate with a hardcoded `{ allowed: true }`. For a single-operator pilot this is masked by application discipline (SQL WHERE filters, per-item try/catch, propose-time decisions). Under self-serve — untrusted tenants, concurrency, vendor retries, dependency outages — the masking breaks and the gaps become live holes.

### The recurring failure mode
A safety primitive exists, is well-designed, and is wired to **exactly one non-enforcing consumer**:

| Primitive | Designed for | Actual only consumer | Gates the danger path? |
|---|---|---|---|
| Signet preflight | capability hard-gate before mutation | nothing — `{allowed:true}` literal x10 | No (GAP-F-001) |
| `operation_manifest` | one-intent → one side effect | baton telemetry (emit.ts) | No (GAP-F-006) |
| `system_mode` / DegradedMode | remove authority on dependency loss | smoke 503 endpoint | No (GAP-F-008) |
| `verifyEventChain` | detect audit tamper | one operator UI page | No (GAP-F-011) |
| `redactionPolicy` | least-privilege capsule projection | a prompt-line label | No (GAP-F-009) |

---

## Real vs. Theater

### Genuinely enforced (verified)
- **Tenant isolation on 44 business tables** — FORCE RLS + fail-closed `app_current_tenant_id()` RAISE + non-super/non-BYPASSRLS app role + `SET LOCAL` txn-scoping (survives stale-pooled-connection attack). (Dim 4)
- **Hash-chain detection** — payload mutation, forged insert, fork, orphan all detectable; **trigger-based append-only** blocks the ordinary app connection. (Dim 5)
- **Propose-then-add-rule bypass closed** — ship-time tenant-policy re-check runs *before* adapter dispatch (`outbound-action.ts:200-226`), with a passing test. This is the best-built part of the spine.
- **Telnyx ingest idempotency** — UNIQUE + ON CONFLICT, tested. (Dim 5/6)
- **Monotonic policy conflict resolution**, **context-capsule membership scrub**, **phase fail-closes to Phase 1**. (Dim 2/3/7)

### Theater (claimed in docs/CLAUDE.md, not enforced in code)
- **Signet preflight / "capability hard-gate"** — `{allowed:true}` at all 10 call sites; no `preflight` method on `SignetClient`; deny branch is dead code. *The single most-cited safety gate is inert.* (GAP-F-001)
- **Ship-time hypervisor decision** — `shipOne` never calls `decide()`; ships off a stale propose-time disposition. (GAP-F-002)
- **`REVOKE UPDATE/DELETE` on `events`** — does not exist; the only REVOKE in the DB is on `business_analyses`. Append-only is trigger-only; the table owner can `DISABLE TRIGGER`. (GAP-F-005)
- **FORCE RLS on `fsm_*` tables** — absent; owner bypasses RLS; **cross-tenant read+write demonstrated live**. (GAP-F-004)
- **Module boundaries "Enforced by Biome (fails CI on cycle)"** — false; only recommended rules; the `persistence → jobs → adapters` dynamic-import evasion is uncaught. (GAP-F-010)
- **FSM booking sync governance** — real Housecall Pro writes with no decision/policy/preflight/idempotency/audit, via a deliberate `persistence → jobs` dynamic import. (GAP-F-003)
- **`system_mode` enforcement** — observe-and-alert only. (GAP-F-008)
- **Capsule `redactionPolicy`** — a label; full raw JSON injected verbatim. (GAP-F-009)
- **HCP webhook idempotency** — none; duplicate webhook re-appends a fresh audit event. (GAP-F-012)
- **`policy_unavailable` / security / quarantine / capability-denied receipts** — none exist; denials masquerade as generic `action_failed`. (GAP-F-016)

---

## Prioritized fixes

### Blockers (gate self-serve activation — must close first)
- **GAP-F-001** Signet preflight is theater (`{allowed:true}` x10; no preflight method). *Foundational — F-002/F-008 depend on it.*
- **GAP-F-002** Shipper bypasses `decide()` at the side-effect boundary.
- **GAP-F-003** FSM booking sync = ungoverned HCP writes via module-boundary evasion.
- **GAP-F-004** `fsm_connections/customers/jobs` lack FORCE RLS → cross-tenant read+write **demonstrated live**.
- **GAP-F-005** No `REVOKE UPDATE/DELETE` on `events`; append-only is trigger-only and owner-bypassable.
- **GAP-F-006** Irreversible vendor paths bypass `operation_manifest`; crash mid-window re-ships.
- **GAP-F-007** No vendor idempotency key anywhere; number provisioning double-bills on retry; no double-ship lock.
- **GAP-F-008** `system_mode` is observe-only; no write path removes authority on dependency loss.

### High (materially unenforced invariants)
- **GAP-F-009** `redactionPolicy` never transforms content (least-privilege leak).
- **GAP-F-010** Module boundaries unenforced (no dependency-cruiser/madge).
- **GAP-F-011** Chain verification never runs automatically.
- **GAP-F-012** HCP webhook not idempotent (duplicated audit event).
- **GAP-F-013** Malformed/unknown tenant policy fails OPEN.
- **GAP-F-014** Reconciler never scheduled.
- **GAP-F-015** No fail-closed test suite (forged-path, double-ship race, crash-boundary, policy-outage, RLS-FORCE meta, restore-drill, dependency-failure).
- **GAP-F-016** No distinct security/capability/`policy_unavailable` audit receipt.

### Medium
- **GAP-F-017** Five tenant-bearing tables (incl. `auth_events`, `tessera_receipts`) have no RLS.
- **GAP-F-018** `chain_seq` unprotected by watermark trigger → invisible chain-head reorder.
- **GAP-F-019** Ship-time/outage failure is terminal; `markActionFailed` masks already-shipped side effects.
- **GAP-F-020** Safety-state transitions not in the audit log; no review-gated resume.

### Low
- **GAP-F-021** `checkPolicies` fails open on an empty-but-not-thrown read.
- **GAP-F-022** Denied access_request has no scope receipt; `withSystem` lacks GUC reset; only one policy uses WITH CHECK.

---

## Recommended sequencing for P1

1. **Make Signet preflight real (GAP-F-001)** — unblocks F-002 and F-008; converts the dead deny branch into the live capability/availability gate the architecture already assumes.
2. **Close the two demonstrated data holes (GAP-F-004 FORCE-RLS, GAP-F-005 REVOKE events)** — the cleanest, highest-certainty fixes (forward migrations) and both are claimed-as-done in committed docs, so they are also a credibility fix.
3. **Move containment to the side-effect boundary (GAP-F-002, F-006, F-007, F-003)** — re-decide + manifest + idempotency key + idempotency-on-retry at every irreversible vendor call; route FSM sync through the shipper. This is the bulk of the work and the heart of "the spine is real."
4. **Make the safety machine load-bearing (GAP-F-008, F-014, F-011)** — wire `system_mode` into the write path, schedule the reconciler and chain-verify cron.
5. **Lock it with tests + boundary enforcement (GAP-F-015, F-010, F-016)** — a fail-closed test suite + dependency-cruiser + distinct denial receipts so these invariants stay real under future refactors.

The good news: the propose-time path, the RLS model for business tables, the hash chain, and the ship-time policy re-check are genuinely well-built. The work is concentrated on (a) one real Signet preflight, (b) two DB migrations, (c) wiring three existing primitives onto the danger path, and (d) the test net that turns "claimed" into "enforced." None of it requires new architecture — it requires connecting the architecture that is already there.

---

## Detailed findings

Full per-gap evidence (file:line) and fixes for GAP-F-001 through GAP-F-022 are in the P0 workflow output. Each blocker/high carries: the exact call sites / schema lines / consumer counts that prove it, and a concrete fix. The above sequencing is the canonical P1 build order.
