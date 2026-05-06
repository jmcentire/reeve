# Runbook — Containment harness failure

**Trigger.** A test in
`tests/integration/observability/containment-runtime.test.ts` failed in
local dev, on a developer's pre-push, or in a future smoke-deploy run.

**Authority.** Containment is load-bearing for slice 2's
`withResourceBudget` primitive (and everything downstream that uses it —
slice 3's Baton control-port client, slice 6's alarm response handlers,
every plugin invocation). A regression here is a stop-ship event. Do not
suppress, skip, or `it.skip` a containment test to unblock a deploy.

## Decision tree

### 1. Was a substantive case (B/C/D/F/G) the failure?

`B*` — cooperative async timeout regression. Investigate Node version
change first. AbortSignal.timeout was added in Node 17.3; if the host
silently downgraded, B-row tests fail. Confirm `node -v` >= 20.

`C*` — fetch / hung HTTP regression. Check for:
- Node version change (fetch became stable in Node 21.0)
- A polyfill or undici version that ignores AbortSignal
- A test-environment proxy (corporate VPN, mitmproxy) that swallows the
  abort and holds the socket

`D*` — pg-cancel regression. Check for:
- node-postgres major version bump (cancellation behavior shifted in
  v8 → v9)
- Test DB lacks `pg_cancel_backend` privilege (rare; superuser test
  account assumed)
- `statement_timeout` ignored — usually a connection-level GUC override

`F1` — pre-aborted signal regression. Same root causes as B/C; usually
the same fix surfaces both.

`G1` — handle-leak detector tripped. Means one of B/C/D leaked a
resource WITHOUT the case-specific witness firing. This is the worst
flavor of failure — case-specific tests said "passed" but the sweep
caught a leak. Read the `_getActiveHandles` snapshot, identify the
leaked handle type (`Timeout`, `Socket`, `TLSSocket`, `Pool`), bisect
back to the case that introduced it.

### 2. Was an UNCONTAINABLE case (E1) the failure?

E1 asserts `elapsed >= 195ms` for a 200ms sync CPU burn under a 50ms
timeout. If E1 fails — i.e., the burn was contained — that means **Node
gained a preemption mechanism we did not know about**. Before celebrating,
investigate:

- Did vitest insert a worker_thread isolation around this test? Some
  vitest pool configurations do; a config change could explain it.
- Did a Node release introduce experimental preemption (`--experimental-*`
  flag)? Read recent Node release notes.
- Is the host running under a virtualization layer that throttles CPU
  in a way that inserts cooperative yields (rare; some tracing tools
  do this)?

If a Node feature genuinely now preempts: update the matrix's E1 row,
update the slice-2 contract derivation, and notify whoever owns the
`bulwark` library (when it lands).

### 3. Was the preflight (`tests/integration/_preflight/`) the failure?

A preflight failure is a **different signal class** than a containment
failure. Treat it as test-environment broken, not code regression:

- `node major version` failed → host has wrong Node. Use `nvm use 20` or
  similar.
- env-var failures → source `~/.profile`, source `.env.test`, restart
  shell.
- DB-reachable failures → start Postgres (`make postgres-up`), apply
  migrations (`make migrate-test`), confirm with `psql`.
- vitest sanity failures → vitest itself is misconfigured. Re-install
  node_modules, check vitest.config.ts for breakage.

A preflight failure should never be ignored; it can mask containment
failures by failing earlier.

## Forced re-investigation triggers

Re-run the harness when any of these is true, even if no test currently
fails:

- Node major version change
- pg major version change
- New stack component lands that introduces a blocking primitive (queues,
  in-process caches, etc.)
- `withResourceBudget` (slice 2) gains a new contract option whose
  semantics depend on a row in the matrix
- Quarterly review (set as a kindex `watch_add` after slice 1 lands)

## What this runbook is not

This runbook addresses **failures of the containment harness itself**
(the test code at `containment-runtime.test.ts`).

It does NOT address production incidents where containment was supposed
to fire but did not — those are slice-6 alarm-as-code responses, with
their own runbooks (one per alarm). Don't conflate the two.

## Escalation

- **Local dev pre-push:** the developer fixes before pushing. Don't
  bypass with `--no-verify` unless you've genuinely diagnosed the cause
  and are confident it's external (e.g., NFS hang on a cleanup test).
- **CI / smoke deploy** (slice 8): block the deploy, page the on-call
  for the slice-2 component owner, post the failure to whatever channel
  reeve operations uses.

## Provenance

This runbook was written as part of slice 1. Updates land in the same
PR as updates to the harness or the capability matrix.
