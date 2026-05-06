# Containment Capability Matrix

**Status:** authoritative output of slice 1's containment proof harness at
`tests/integration/observability/containment-runtime.test.ts`. Re-run on:
- Node major version change (currently >= 20)
- node-postgres major version change
- Any slice-2 design assumption that depends on a row of this table
- Quarterly, even if nothing else changed

If the harness fails, do NOT silently fix the test — fix the underlying
runtime assumption or admit the contract has shifted. Update this matrix
in the same commit.

## Reading the matrix

- **Failure mode** — the FMEA description of what's going wrong in production.
- **Containment mechanism** — what the harness uses (NOT what the wrapped
  code assumes).
- **Witness** — the independent measurement that proves containment fired
  (timing assertion, handle count, pool acquisition).
- **Verdict** — `containable` (slice 2 can promise this) /
  `partial` (works under specific conditions, documented) /
  `uncontainable` (cooperative containment doesn't apply; alternative
  required).
- **Residual risk** — what containment does NOT cover.
- **Slice-2 contract** — how `withResourceBudget` will surface this case
  to callers.

## Matrix

| ID | Failure mode | Mechanism | Witness | Verdict | Residual risk |
|----|--------------|-----------|---------|---------|---------------|
| B1 | Promise that never resolves | `Promise.race` + `AbortSignal.timeout` | timing within budget+slack | containable | Underlying promise still pending; callers must drop references to allow GC |
| B2 | Pure timer firing | `AbortSignal.timeout` self-test | timing within budget+slack | containable | None — this is the timing baseline |
| B3 | Nested async respects parent signal | signal-aware inner fn | terminal value `'inner-aborted'` | containable | Inner fn must check signal — non-checking fns are case F2 (uncontainable) |
| C1 | Hung HTTP fetch (server accepts, never replies) | `fetch({ signal: AbortSignal.timeout })` | timing within budget+slack | containable | TCP socket TIME_WAIT lingers in kernel; not a Node leak |
| C2 | 10 sequential hung fetches | same | active-handle count delta ≤ 2 | containable | Same as C1 |
| D1 | `pg_sleep(10)` with `statement_timeout` set | server-side cancel via `SET LOCAL statement_timeout` | timing within budget + 300ms cancel slack; PG error code `57014` | containable | `statement_timeout` must be set BEFORE the slow query; setting it inside a hung transaction does not retroactively cancel |
| D2 | Connection leak after `statement_timeout` | post-cancel pool acquisition | acquiring pool.max in parallel succeeds | containable | None for `statement_timeout`-cancelled queries; explicitly `client.end()`'d connections DO leak from the pool's accounting |
| D3 | Long query cancelled via side-channel `pg_cancel_backend` | secondary connection issues cancel | timing + Error returned on long-query promise | containable | Requires a second connection; under pool-exhaustion conditions, side-channel cancel cannot run |
| E1 | Synchronous CPU burn (`while` loop, no `await`) | none — Node cannot preempt | timing OVERRUNS budget by 4x; signal fires but ignored | uncontainable cooperatively | Slice 2 MUST document `worker_threads` as the only path for CPU-bound code |
| F1 | Pre-aborted signal | call-site short-circuit | timing < 50ms | containable | None |
| F2 | Function that ignores its signal | not in harness; inverse of B3 | n/a | uncontainable cooperatively | Slice 2 MUST register such functions as `signalRespecting: false` and apply containment via worker_thread isolation, not signal |

## Slice-2 contract derivation

From the matrix above, `withResourceBudget` can promise:

```
withResourceBudget<T>({
  timeoutMs: number;
  fallback: () => T | Promise<T>;
  signalRespecting: boolean;        // when false, primitive uses worker_thread
  pgStatementTimeoutMs?: number;    // for DB-bound work
  tags: { component: string; op: string };
}, fn: (signal: AbortSignal) => Promise<T>): Promise<T>;
```

Behaviors:

- `signalRespecting: true` + `fn` honors signal → containable per B/C/D.
- `signalRespecting: false` → primitive must run `fn` in a worker_thread
  with `worker.terminate()` as the kill switch. Documented in slice 2.
- `pgStatementTimeoutMs` set → primitive issues `SET LOCAL
  statement_timeout` on entry; slice 2 verifies the wrapper composes
  correctly with the existing `withTenant` helper.
- `fallback` returns the same shape as `fn`; type-system enforced.
- Tags propagate to logger and Sentinel via async-context.

## Cases NOT yet covered (open work for the harness)

- **Child process runaway.** A spawned child holding stdout/stderr handles
  past parent's `kill(SIGTERM)`. Out of scope for slice 1 (Reeve has no
  child-process flow today). Add when first introduced.
- **Native code blocking.** A native module (e.g., a sync crypto operation
  on a 10MB buffer) blocks the event loop without yielding. Same containment
  class as E1 (uncontainable cooperatively).
- **Disk I/O hang.** `fs.readFile` against a hung NFS mount or `fs.write`
  with `pause()` flow control. Out of scope until Reeve introduces
  filesystem I/O on the request path.
- **DNS resolution hang.** Pre-fetch DNS lookup hanging; not separately
  testable from C (fetch already exercises this via the URL scheme).
  Containment is the same: `AbortSignal.timeout` on the surrounding fetch.

## Forced-failure assertions (the test-the-test layer)

The harness asserts that **uncontainable cases ARE uncontainable** (E1).
If E1 ever passes — i.e., the sync CPU burn finishes within budget — that
is a SIGNAL that something has changed in Node's runtime contract, not a
test failure. Investigate, don't suppress. Update this matrix.

## Review cadence and ownership

- **Owner:** Reeve infra (jmcentire) until a stack-level component takes it
  over (likely `bulwark` — see `docs/production-stability-roadmap.md`).
- **Review on:** every new slice-2 contract assumption, every Node minor
  version, quarterly otherwise.
- **Where re-run results land:** kindex node `containment-capability-matrix-{YYYY-MM-DD}`,
  linked to this file.
