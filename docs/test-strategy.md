# Reeve Test Strategy

Testing approach across unit, integration, end-to-end, and chaos. The architecture in [architecture.md](architecture.md) carries strong invariants (tenant isolation, exclusion constraints, append-only event log, hypervisor gating) that the test strategy enforces directly. Cross-references: [repo-structure.md](repo-structure.md), [risk-register.md](risk-register.md).

## Philosophy

- **Real dependencies for integration tests, not mocks.** A mocked database does not enforce row-level security. A mocked exclusion constraint does not catch the race condition. The tests that matter most for reeve fail loudly when a real Postgres connection is involved and pass silently when it isn't.
- **Test the invariants, not the implementations.** The exclusion constraint is the invariant. The agent-state-derivation function is the invariant. The hypervisor's review-class assignment is the invariant. Implementation details (which file, which function name) change; the invariants persist.
- **Property-based tests where the invariant is universal.** Tenant isolation should hold under any permutation of operations across tenants. No table of examples exhausts that space; property-based testing does.
- **Speed matters less than fidelity.** A test that takes 2 seconds against real Postgres is more valuable than 100 tests in 0.1 seconds against an in-memory mock. Test the things that matter, not the things that are easy to test.

## Test Layers

### Unit

Pure-logic tests. No I/O, no Postgres, no network. Fast (sub-millisecond per test) so they run on every save during development.

Targets:
- `src/domain/` — type constructors, validation logic, event factories, customer-dedup primitives.
- `src/hypervisor/` — review-class classifier, confidence-score combiners, decision function (input: action proposal + class + phase + signet-preflight-result; output: ship/queue/reject).
- `src/agents/` prompt-construction logic — the deterministic part of agent code (tool definitions, prompt assembly from state slices). The Claude API call itself is integration-tested against a recorded fixture, not unit-tested.

Approach: Vitest, no external dependencies, parallelized aggressively.

Coverage target: every public function in `domain/` and `hypervisor/` has at least one happy-path test and one boundary or error case test. Coverage % is a side effect, not a goal.

### Integration

Tests against real dependencies — real Postgres, real fixtures. Run in CI on every push and locally with `make test:integration`. Slow (seconds per test); not run on every save.

Targets:

#### Persistence
- **Tenant isolation**: with two tenants and a populated database, every query without `app.current_tenant_id` set fails. Every query with one tenant's context returns only that tenant's rows. Verified across all business tables.
- **Row-level security**: an attempted UPDATE / DELETE / SELECT with a non-matching `app.current_tenant_id` raises an RLS policy violation, not a silent empty result.
- **Event log immutability**: the application database role cannot UPDATE or DELETE on the `events` table; an integration test attempts both and asserts PERMISSION DENIED.
- **Exclusion constraint**: two concurrent INSERTs into `bookings` with overlapping `time_range` and same `resource_id` and same `tenant_id` — one succeeds, one fails with a constraint violation. Test using a goroutine-style barrier (await both connections to be at BEGIN, then commit both, expect exactly one error).
- **Cascade and orphan rules**: deleting a tenant archives but does not cascade-delete (audit chain stays intact). Test fixtures cover archive semantics.

#### Adapters
- **Telephony contract tests**: the same test suite runs against the Plivo and Twilio sandbox accounts. Send an SMS via the adapter's `sendSms` method; verify it appears in the sandbox's outbound log. Receive a webhook from the sandbox; verify the adapter parses it correctly. The contract suite is the gate that says both adapters are interchangeable.
- **Email**: against a Gmail test account (a Workspace test domain owned by reeve). Send and receive, verify message persistence and threading.
- **Calendar**: against a Google Calendar test account; create / update / delete events; verify webhook deliveries.
- **Stripe Connect**: against Stripe's test mode. The "operator goes through Connect onboarding" path is automated using Stripe's test-mode KYC bypass. Charges, refunds, disputes all exercised against test fixtures.
- **Imports**: against canned QuickBooks Online sandbox responses, Stripe test-mode data, and CSV fixtures. The imports must be idempotent — re-running the same import produces no new records.

#### Webhooks
- **Signature verification**: every webhook handler refuses an unsigned or wrongly-signed request with 401 and emits a warn-level log. Tested with a forged signature for each provider.
- **Replay protection**: a webhook with the same signature ID arriving twice is processed only once; the second is a no-op (idempotency keys per provider).

#### Hypervisor
- **Review-class assignment**: every action type maps to exactly one review class. Test verifies the table.
- **Phase-aware gating**: in Phase 1, every action queues; in Phase 2, confidence-above-threshold ships and below queues; in Phase 3, routine ships unconditionally and sensitive always queues.
- **Signet preflight integration**: a Signet rule that rejects an action causes the hypervisor to return `reject` with the rule reason. A Signet rule that requires-confirmation causes the hypervisor to return `queue-for-review`. Test both via the Signet stub in v0 and against real Signet in v0.1 contract tests.

#### Agents
- **Agent-loop replay**: a recorded set of inbound messages with operator-confirmed-correct outputs. Each is replayed through the agent loop; the agent's draft is compared against the recorded operator-edit-applied output. Allow some semantic drift but flag any structural drift (different intent classification, different action type).
- **Tool use validation**: the agent never emits an action that the hypervisor can't classify. Tool definitions are tested as types — every tool the agent has access to has a corresponding review class.

#### Jobs
- **pg-boss integration**: jobs enqueue, run, retry on failure, and respect tenant context.
- **Scheduled jobs**: morning summary fires at the right tenant-local time across DST transitions; reminders fire at the right offset.

### End-to-End

Full operator journeys exercised through the HTTP layer. Postgres + adapters + agents + hypervisor + UI all live, with vendor sandboxes.

Scenarios (minimum set for v0):

1. **Signup and onboard**: an operator signs up via the marketing form, completes magic-link auth, OAuths Google + QuickBooks, completes Stripe Connect onboarding (test-mode KYC bypass), provisions a Plivo number, lands on an empty review queue.
2. **Inbound SMS to approved response**: an SMS arrives via Plivo sandbox, the agent drafts a response, the response appears in the review queue, the operator approves via HTMX-driven UI, the response goes out via Plivo sandbox and shows in the conversation timeline.
3. **Inbound voice to booked appointment**: a call arrives, transcript ingests, the agent proposes a booking, the operator approves, the booking writes to Google Calendar and the database.
4. **Operator conversational config**: the operator says "stop booking Sundays" via the chat interface; the next attempt to book a Sunday is rejected by the hypervisor with the reason; the operator says "show me Bob's account" and gets a rendered profile.
5. **Import bootstrap**: the operator connects QuickBooks Online to a sandbox tenant; the import runs; the post-import review screen displays correctly; the operator confirms; the agent's first quote against the bootstrapped pricing model is reasonable.
6. **Cross-channel customer dedup**: an SMS, an email, and a calendar invite all arrive from the same person via three identifiers; verify one customer record and one conversation timeline.
7. **Refund queue**: a customer texts requesting a refund. The agent recognizes the sensitive class and queues for review with the relevant context. Operator approves. Refund issues via Stripe sandbox. Event log records the chain.

E2E tests run on a schedule (nightly) plus before any deploy. Slower than integration; tolerable.

### Chaos / Resilience

Deferred until v0.5+ when the product is stable enough that chaos has signal. Then:

- **Postgres connection drop**: simulate connection drop mid-transaction; verify graceful recovery, no double-writes.
- **Plivo webhook flood**: send 1000 webhooks in a 10-second burst; verify the queue drains without losing or duplicating any.
- **Anthropic API timeout**: inject 30-second delays; verify the agent loop's timeout and retry behavior; verify operator's chat UI degrades to "the assistant is slow" rather than hanging.
- **Time-zone DST transition**: run e2e tests during a simulated DST jump; verify scheduled jobs fire correctly across the transition.

### Phase-Transition Tests (v0.5+)

When the apprentice training pipeline goes live, dedicated tests cover the phase mechanics:

- **Phase 1 → Phase 2 promotion**: when the labeled corpus exceeds the threshold, the system offers Phase 2 promotion to the operator. Test the promotion gate and the operator's accept/decline flow.
- **Phase 2 correlation tracking**: with a synthetic operator that always accepts the agent's draft, correlation should converge to 1.0. With a synthetic operator that always edits, correlation should reflect the edit rate.
- **Phase 2 → Phase 3 promotion**: same shape, gated on per-class correlation threshold + minimum-elapsed-time.
- **Phase 3 → Phase 2 fallback**: when correlation drops below the regression threshold for a rolling window, the action class auto-falls-back to Phase 2 with operator notification. Test by simulating a correlation drop.

## Tenant Isolation: The Test that Matters Most

This deserves a dedicated section. Every other failure is recoverable. Cross-tenant data leakage is a credibility-ending event.

A property-based test runs in CI on every push:

```
For all sequences of operations (create_customer, create_booking, create_invoice, send_message, run_agent, ...)
  across two distinct tenants A and B,
  with operations interleaved in arbitrary order,
  with arbitrary concurrent execution within each tenant:
    after the sequence completes, neither tenant's data should appear in the other tenant's queries
    and the event log for each tenant contains only that tenant's events.
```

This is run with fast-check generating thousands of permutations. The cost (a few minutes per CI run) is worth it.

Additional regression tests:
- Every new API route added must include a test that validates tenant context is required to access it.
- Every new database query must be reviewed (or linted) for a `tenant_id` filter or a session variable check. A future lint rule should attempt to detect this automatically.

## Signet Preflight Tests

Signet rules are the dynamic policy layer that the hypervisor consults. Rule misconfiguration is a credible bug source.

- **Rule unit tests**: every Signet rule has tests covering its truth table — when does it allow, when does it require confirmation, when does it deny.
- **Rule integration tests**: the hypervisor invokes Signet on every action; tests verify the round-trip from action proposal through Signet evaluation to hypervisor decision.
- **Rule shadow-mode tests** (v0.5+): when a new rule is added, it runs in shadow mode (logging what it *would* do) for a configurable period before becoming load-bearing. This catches cases where the rule is too restrictive or misconfigured. Shadow-mode is an existing Signet capability per its own design.
- **No rule covers a real-world action class with no test**. Coverage is enforced by a pre-deploy check.

## CI Configuration

- **GitHub Actions** for v0. Free tier covers two-week sprint volume.
- Jobs in CI:
  - `lint` — Biome.
  - `typecheck` — `tsc --noEmit`.
  - `unit` — Vitest unit suite. Fast.
  - `integration` — Vitest integration suite with a Postgres service container (`postgres:16-alpine`) and pg_trgm + btree_gist + pgvector extensions enabled. Slower; runs on PRs and main.
  - `e2e` — Vitest e2e suite. Runs on a schedule (nightly) and on tags. Slowest; not on every PR.
  - `dependency-rules` — a lint check that validates the module dependency graph in [repo-structure.md](repo-structure.md). Fails on any cycle or any forbidden import.
- **Failed CI never merges to main**. The branch protection rule is non-negotiable.
- **Production deploys** run only from `main` after CI is green and after a 5-minute soak time on staging.

## Test Data and Fixtures

- **Tenant fixtures**: a small library of canonical tenants for tests. "Bob's Plumbing" has 30 customers, 200 messages, 50 bookings, a pricing model. "Sarah's Salon" has different volumes, different services. These fixtures are versioned in `tests/fixtures/` and seeded into integration test DBs.
- **External-system fixtures**: canned QuickBooks Online API responses, Stripe API responses, Plivo webhooks, Gmail messages. Stored in `tests/fixtures/external/`. Refreshed quarterly against live sandbox APIs.
- **No PII in fixtures**. All names, phones, emails are clearly synthetic (`+15555550100`, `bob@reeve-test.invalid`).

## Coverage Targets

Coverage % is a measurement, not a goal. The targets:

- `domain/` — 95%+ (it's pure logic and easy to test; uncovered code is a smell).
- `hypervisor/` — 95%+ (correctness here is paramount).
- `persistence/` — measured by the integration test suite covering the real invariants; line coverage is less meaningful.
- `agents/` — replay coverage as the metric, not line coverage. The recorded scenarios are the spec.
- `web/` — the e2e suite covers the operator journeys; line coverage of UI rendering is not pursued.

## Out of Scope for v0

- Load testing. Wait for measured load.
- Penetration testing. Hire an external firm in v1 once the system is stable enough that a pentest finds non-trivial issues.
- Chaos engineering. Defer to v0.5+ as noted above.
- Cross-region failover testing. v0 is single-region.

## Test Maintenance

Tests rot. The plan includes:

- Quarterly review of test relevance — delete tests that no longer correspond to current behavior; add tests for behaviors that have shifted.
- Incident postmortems must produce a regression test (per kindex constraint pattern: every incident becomes a test).
- Flaky tests are quarantined immediately and fixed within a sprint or deleted. No tolerance for "it's flaky but it usually passes."
