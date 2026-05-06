# Multi-Tenant Containment Capability Matrix

**Status:** authoritative output of slice 1.5's multi-tenant containment
harness at `tests/integration/observability/multi-tenant-containment.test.ts`.

Multi-tenancy is the LOAD-BEARING claim of Reeve's architecture. A
containment matrix that only proves single-process behavior is an
incomplete contract. This matrix proves Tenant A misbehaving cannot
degrade Tenant B's service beyond declared budget.

## Reading the matrix

- **Adversary load** — what Tenant A is doing wrong.
- **Victim test** — what Tenant B is doing normally.
- **Containment mechanism** — what isolates them.
- **Witness** — independent measurement of Tenant B's outcome.
- **Verdict** — `containable` (Tenant B's metrics within budget) /
  `partial` (works under specific conditions) /
  `uncontainable` (cooperative isolation does not apply).

## Matrix

| ID | Adversary load | Victim test | Mechanism | Witness | Verdict |
|----|---------------|-------------|-----------|---------|---------|
| MT-A1 | Tenant A holds 3/4 connections in long pg_sleep with statement_timeout | Tenant B issues SELECT 1 | pg statement_timeout releases A's connections; pool round-robins | B's elapsed < adversary timeout + slack | containable |
| MT-A2 | Tenant A saturates all 4 connections | Tenant B SELECT 1 with patient wait | Same; B blocks until first cancel releases | B's elapsed bounded by adversary statement_timeout | containable |
| MT-B1 | Tenant A floods microtask queue (loop on setImmediate, 500ms) | Tenant B pg query via withTenant | Cooperative async fairness; event loop drains microtasks fairly | B's elapsed ≤ baseline + 500ms slack | containable |
| MT-C1 | Tenant A holds FOR UPDATE row-lock on its own conversation row, 1s | Tenant B UPDATE on its own conversation row | Postgres row-level locking + RLS scoping; different rows entirely | B's elapsed < 500ms | containable |
| MT-D1 | None (this is an OBSERVABILITY case, not a forced-failure case) | Process allocates 32MB | `process.memoryUsage()` reports growth | heap-used delta is positive | observable (uncontainable per slice 1's matrix) |

## Slice-2 contract derivation (multi-tenant additions)

From this matrix, `withResourceBudget` (aegis primitive) MUST:

1. Tag every wrapped call with `tenant_id`. Required for the per-tenant
   metrics that this matrix's witnesses depend on.
2. Propagate the tenant tag through `AsyncLocalStorage` so nested calls
   inherit it without explicit threading.
3. Emit a `pool_acquisition_wait_ms` metric per call, broken out by
   tenant. Slice 5's canary thresholds will reference per-tenant wait
   distributions, not just global ones.
4. Refuse to wrap a fn that issues raw `pool.connect()` outside
   `withTenant` — the tenant tag must be set BEFORE the connection
   request, otherwise the per-tenant metrics are bogus.

## Cases NOT yet covered (open work for the harness)

- **Cross-tenant pg_boss queue saturation.** Slice 3 will introduce a
  Baton WAL consumer; if Tenant A floods that queue, Tenant B's
  consumer-side latency must remain bounded. Add the case once the WAL
  exists.
- **In-memory cache collision.** Reeve has no cross-tenant in-memory
  caches today. If one is added, this matrix gains a case for it.
- **CPU starvation across worker_threads.** When slice 2 introduces
  worker_thread isolation for compute-bound code, add a case proving
  Tenant A's worker_thread CPU burn does not delay Tenant B's
  worker_thread.
- **Disk I/O contention.** Reeve has no filesystem write path today.
  Add when first introduced.

## Forced-failure assertions (the test-the-test layer)

The matrix above asserts containment under specific adversary loads.
A REGRESSION here looks like:

- MT-A1 fails because B's elapsed is now > 1500ms — the pool changed
  semantics or the adversary's statement_timeout isn't releasing.
- MT-C1 fails because B is now blocked for the full 1000ms — somebody
  changed the schema in a way that introduced cross-tenant locking
  (e.g., a global index lock).

In any of those cases, do NOT simply relax the budget bounds. The test
is the contract; if the implementation drifted, restore the
implementation, not the test.

## Review cadence and ownership

- **Owner:** Reeve infra (jmcentire). When `aegis` lands as a separate
  component, multi-tenant tests follow it (with Reeve as the consumer
  for Reeve-specific scenarios).
- **Review on:** every change to `withTenant`, every pool config
  change, every new shared-resource introduction.
- **Where re-run results land:** kindex node `multi-tenant-capability-matrix-{YYYY-MM-DD}`,
  linked to this file.
