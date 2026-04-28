# Sprint Deliverables

The executable companion to [build-plan.md](build-plan.md). Each sprint has file-level deliverables, specific tests, and verifiable exit criteria. The user can validate each sprint end-of-cycle by running the demo commands and seeing the expected outputs.

Cadence: autonomous on Sprint 0 (foundations are mostly mechanical), pair-style starting Sprint 1 (persistence + RLS is where bugs are credibility-ending). Local-first development through Sprint 7; production deploy in Sprint 8.

Cross-references: [build-plan.md](build-plan.md), [repo-structure.md](repo-structure.md), [tech-stack.md](tech-stack.md), [test-strategy.md](test-strategy.md), [risk-register.md](risk-register.md).

---

## Sprint 0 — Foundations (5 working days)

**Goal.** Working dev loop, CI, deployment scaffolding, and project conventions such that every subsequent sprint ships safely.

**Deliverables.**

- Private repository at `github.com/jmcentire/reeve`.
- `package.json` (Node LTS, TypeScript strict, Hono, pg, pg-boss, Vitest, Biome, dbmate via npm-script wrapper).
- `tsconfig.json` (strict, `moduleResolution: nodenext`, `noUncheckedIndexedAccess`).
- `Dockerfile` (multi-stage; final runtime image small).
- `docker-compose.yml` (Postgres 16 with `pgvector`, `pg_trgm`, `btree_gist` extensions; optional Signet stub container).
- `Makefile` with targets: `dev`, `test`, `test:integration`, `test:e2e`, `lint`, `type-check`, `migrate`, `migrate:create`, `deploy-staging`, `psql`, `clean`.
- `.github/workflows/ci.yml` running `lint`, `type-check`, `test`, `test:integration` (with Postgres service container) on every push.
- `src/` skeleton with module-boundary placeholder files (interfaces only, dependency-rules-lint configured to fail CI on cycle).
- `migrations/` directory (empty; dbmate-managed).
- `tests/` skeleton with vitest config + one trivial passing test.
- `ops/fly.staging.toml` for staging deploy (single shared-cpu-1x in `iad`).
- `ops/scripts/migrate.sh` (dbmate wrapper).
- `marketing/index.html` (one-page placeholder, no JS, Tailwind CDN).
- `CLAUDE.md` — project conventions for future Claude sessions: dependency rules, "no vendor SDKs in domain/", "real Postgres in integration tests", "server-rendered HTML, no SPA", pointers to architecture and plan docs.
- `REVIEW.md` — automated-code-review prompts (per global CLAUDE.md directive).
- `.gitignore`, `.envrc.example`, `.editorconfig`.
- `README.md` — minimal; points at `docs/`.

**Tests.**

- `make dev` brings up Postgres + a hello-world Hono server in <30 seconds (manual check, scriptable timing).
- `make test` runs and passes one trivial vitest case.
- `make lint` passes (Biome configured).
- `make type-check` passes.
- `make migrate` runs cleanly against empty DB (no-op since no migrations yet).
- GitHub Actions CI completes green on a feature-branch push in <5 minutes.

**Exit criteria.**

- Repo exists at `github.com/jmcentire/reeve` (private).
- All `make` targets work locally on a fresh clone.
- CI passes on a push.
- One staging deploy succeeds (proves the path; daily dev is local from here).

**Demo.**

```bash
$ git clone git@github.com:jmcentire/reeve.git && cd reeve
$ cp .envrc.example .envrc && direnv allow   # populate API keys from ~/.profile
$ make dev
[postgres up] [reeve up on :8080]
$ curl localhost:8080/health
{"status":"ok","version":"0.0.0"}
$ make test
PASS  tests/unit/hello.test.ts
$ make deploy-staging      # one-time proof
$ curl https://staging.reeve.tools/health
{"status":"ok","version":"0.0.0"}
```

**Gate.** Sprint 0 completes when the demo produces the expected output. No conditions block Sprint 1 — this is foundational scaffolding.

---

## Sprint 1 — Persistence and Tenant Isolation (10 working days)

**Goal.** The relational source of truth, append-only event log, and bulletproof tenant isolation. Get this wrong and every later sprint pays. Pair-style review on this sprint specifically.

**Deliverables.**

- Migrations 0001-0011 (numbered; raw SQL via dbmate):
  - `0001_extensions.sql` — `pgvector`, `pg_trgm`, `btree_gist`.
  - `0002_tenants_and_operators.sql` — tenant + operator tables, status enum.
  - `0003_signet_vault_stub.sql` — encrypted credential storage, env-key derivation.
  - `0004_customers.sql` — customer + addresses + phones + emails (one-to-many for each).
  - `0005_conversations_and_messages.sql` — conversation thread + messages with channel tag.
  - `0006_services_and_pricing.sql` — service catalog + pricing-rule table.
  - `0007_bookings.sql` — bookings with `tstzrange`, `EXCLUDE USING gist (resource_id WITH =, tenant_id WITH =, time_range WITH &&)`.
  - `0008_invoices_and_payments.sql` — invoices, line items, payments.
  - `0009_vendors.sql` — vendor records.
  - `0010_events_append_only.sql` — events table with `REVOKE UPDATE, DELETE` from app role.
  - `0011_actions_and_review_queue.sql` — proposed actions with disposition.
- Row-level security policies on every business table: queries require `app.current_tenant_id` session variable.
- `src/domain/` — TypeScript types for all entities. Pure types, no I/O.
- `src/persistence/pool.ts` — pg pool with tenant-context middleware.
- `src/persistence/tenant-context.ts` — `withTenant(tenantId, fn)` wrapper that sets `app.current_tenant_id` for the connection.
- `src/persistence/customers.ts`, `bookings.ts`, `invoices.ts`, `events.ts`, etc. — CRUD via raw SQL with tenant context.
- `tests/integration/persistence/`:
  - `rls.test.ts` — queries without tenant context fail with a clear error.
  - `tenant-isolation.property.test.ts` — fast-check property test, 1000+ permutations across two tenants.
  - `exclusion-constraint.test.ts` — concurrent booking inserts; one wins, one fails.
  - `event-immutability.test.ts` — UPDATE/DELETE on events table raises `permission denied`.
  - `cascade-rules.test.ts` — tenant archive does not affect other tenants.

**Tests.**

- `make test:integration` brings up Postgres in Docker and runs the suite. All pass.
- `make test:property` runs fast-check at higher iteration counts (10k+) for tenant-isolation.

**Exit criteria.**

- Every integration test passes locally and in CI.
- Property-based test runs 1000 permutations in <60 seconds without finding a leak.
- Migration application from empty DB completes in <30 seconds.

**Demo.**

```bash
$ make migrate
[applying 11 migrations] [done in 4s]
$ make test:integration
PASS  tests/integration/persistence/rls.test.ts (8 tests)
PASS  tests/integration/persistence/tenant-isolation.property.test.ts (1000 permutations)
PASS  tests/integration/persistence/exclusion-constraint.test.ts (3 tests)
PASS  tests/integration/persistence/event-immutability.test.ts (4 tests)
PASS  tests/integration/persistence/cascade-rules.test.ts (5 tests)
$ make psql
> SELECT * FROM customers;
ERROR: tenant context required (app.current_tenant_id is not set)
> SET app.current_tenant_id = 'tenant_test';
> SELECT * FROM customers;
(0 rows)
```

**Gate.** Sprint 2 starts when integration tests have run green for one continuous week of CI. No flaky tests permitted; quarantine + fix immediately.

---

## Sprint 2 — Auth, Operator Accounts, Capability Stubs (10 working days)

**Goal.** Operator can sign up, log in, OAuth their tools, and have credentials stored in the Signet stub.

**Deliverables.**

- `src/web/auth/` — magic-link auth, session middleware (signed cookies, sessions in Postgres).
- `src/web/auth/magic-link.ts` — issues magic link, single-use, 15-minute expiry.
- Resend integration for magic-link delivery.
- `src/signet/interface.ts` — Signet client interface (matches future real Signet API).
- `src/signet/stub.ts` — in-DB encrypted vault, env-key derivation, documented threat model.
- `src/web/operator/onboarding.tsx` — conversational onboarding agent (Hono JSX).
- Google OAuth flow (Calendar + Gmail scopes); refresh-token handling.
- QuickBooks OAuth flow (read scopes).
- Stripe Connect Express onboarding link generation; return webhook handler.
- `tests/integration/auth.test.ts`, `signet-stub.test.ts`, `oauth-google.test.ts`, `oauth-quickbooks.test.ts`, `stripe-connect.test.ts`.

**Tests.**

- Operator can sign up via test client and end up with a session.
- Magic link is single-use (second click fails).
- OAuth Google → token persisted → token refresh works.
- OAuth QuickBooks → token persisted.
- Stripe Connect Express link generation produces a valid URL; return handler stores the connected-account ID.
- Signet stub: store, retrieve, rotate-encrypt-key all work.

**Exit criteria.**

- Signup → magic link → authenticated session works end-to-end against test client.
- All three OAuth flows complete and tokens persist + auto-refresh.
- Stripe Connect Express link returns to reeve correctly.
- Signet stub abstraction interface matches future real Signet's API surface (verified by reading Signet's documented endpoints in `~/Code/signet/docs/`).

**Demo.**

```bash
$ make dev
$ open http://localhost:8080/signup
[fill form: email]
[check inbox: magic link]
[click magic link → /onboarding]
[OAuth Google: see calendar events listed]
[OAuth QuickBooks sandbox: see customer count]
[Stripe Connect Express: complete sandbox KYC]
$ make psql
> SET app.current_tenant_id = 'tenant_<id>';
> SELECT vendor, has_credentials FROM signet_vault_stub;
 vendor    | has_credentials
-----------+-----------------
 google    | t
 quickbooks| t
 stripe    | t
```

**Gate.** End-to-end signup demonstrated on local. Sprint 3 begins.

---

## Sprint 3 — Telephony Adapter and Inbound (10 working days)

**Goal.** Customer calls or texts the tenant's reeve number; message lands in conversations table associated with the right customer record.

**Deliverables.**

- `src/adapters/telephony/interface.ts` — `Telephony` interface (`sendSms`, `placeCall`, `provisionNumber`, `webhookHandler`).
- `src/adapters/telephony/plivo.ts` — Plivo implementation (primary).
- `src/adapters/telephony/twilio.ts` — Twilio implementation (fallback; passes contract tests).
- `ops/scripts/provision-tenant.sh` — creates per-tenant Plivo subaccount + provisions a number.
- `src/web/webhooks/plivo.ts` — inbound voice + SMS webhook handlers; verifies signature; writes to conversations.
- `src/persistence/conversations.ts` (extended) — message append; channel-tagged.
- `src/domain/customer-dedup.ts` — phone-match → existing customer; new phone → new customer.
- `src/jobs/inbound-message.ts` — pg-boss job that processes one inbound message → context bundle.
- R2 client wrapper (`src/storage/r2.ts`) — call recording uploads.
- `tests/integration/adapters/telephony/plivo-contract.test.ts`, `twilio-contract.test.ts`, `inbound-sms.test.ts`, `inbound-voice.test.ts`, `customer-dedup.test.ts`.

**Tests.**

- Adapter contract test against Plivo sandbox: send SMS via adapter → see in sandbox outbound log.
- Adapter contract test against Twilio sandbox: same.
- Inbound SMS webhook → message appears in conversations within 5 seconds.
- Inbound voice webhook → recording uploaded to R2 → transcript stored in messages.
- Customer dedup: same phone two messages → same customer record + same conversation; new phone → new customer.

**Exit criteria.**

- A real SMS to the test reeve number lands in the conversations table within 5 seconds, attributed to the right customer.
- A real voice call records to R2 and the transcript appears in the conversation thread.
- Both Plivo and Twilio adapter contract tests pass.

**Demo.**

```bash
$ ops/scripts/provision-tenant.sh tenant_test
[provisioned subaccount, number +1XXX-XXX-XXXX]
$ make watch-inbound
[listening for inbound webhooks...]
# (from your phone, text the reeve number)
[3.2s] Webhook received: type=sms from=+1YYY direction=inbound
[3.5s] Customer dedup: matched existing tenant_test/cust_42
[3.6s] Message stored: msg_789 in conversation conv_123
# (from your phone, call the reeve number)
[recording uploaded to r2://reeve/tenant_test/recordings/...]
[transcript stored: msg_790]
```

**Gate.** Real-phone test passes. Sprint 4 begins.

---

## Sprint 4 — Email, Calendar, Cross-Channel Dedup (10 working days)

**Goal.** Email and calendar events flow into the same customer-keyed conversation timeline. Same human across channels resolves to one customer.

**Deliverables.**

- `src/adapters/email/interface.ts` + `gmail.ts` — Gmail adapter.
- `src/adapters/calendar/interface.ts` + `google.ts` — Google Calendar adapter.
- Gmail Pub/Sub push subscription handler (`src/web/webhooks/gmail.ts`).
- Google Calendar watch-channel handler (`src/web/webhooks/google-calendar.ts`).
- `src/domain/customer-dedup.ts` (extended) — exact phone match, exact email match, fuzzy review queue (no auto-merge on fuzzy).
- `src/persistence/projections/conversation-timeline.ts` — customer-keyed, channel-annotated thread builder.
- `tests/integration/adapters/email/gmail-contract.test.ts`, `adapters/calendar/google-contract.test.ts`, `cross-channel-dedup.test.ts`, `conversation-timeline.test.ts`.

**Tests.**

- Email to connected Gmail address lands in `messages` within 60 seconds, attributed to right customer.
- Calendar event create/update/delete syncs to `bookings`.
- Booking written via the agent (next sprint) round-trips to Google Calendar.
- Cross-channel scenario fixture: same human, three channels, one customer, one timeline.
- Fuzzy match (e.g., similar names, no exact phone/email match) does NOT auto-merge — goes to review queue.

**Exit criteria.**

- The same human you texted in Sprint 3 can email and the email threads into the same conversation.
- A booking event in Google Calendar appears in the bookings table within 60 seconds.

**Demo.**

```bash
$ make watch-inbound
# from email, send to the OAuthed Gmail address
[12s] Email received: from=jeremy@example.com subject="hi"
[12.3s] Customer dedup: matched cust_42 by email
[12.5s] Message stored, threaded into conv_123 alongside SMS history
# create a calendar event
[8s] Calendar event ingested: booking_456 added to tenant_test
```

**Gate.** Cross-channel customer resolution demonstrated. Sprint 5 begins.

---

## Sprint 5 — Agent Loop, Hypervisor, Phase 1 Review Queue (10 working days)

**Goal.** Inbound message → agent draft → review queue → operator approves → action ships. End-to-end Phase 1 operation.

**Deliverables.**

- `src/agents/orchestrator.ts` — routes inbound to the right role.
- `src/agents/receptionist.ts`, `scheduler.ts`, `pricing.ts`, `collections.ts`, `summarizer.ts`.
- `src/agents/prompts/` — role prompt files; each includes the untrusted-input frame and the principal-serving disposition snippet.
- `src/agents/prompts/operator.md` — operator-facing agent prompt (broader capabilities).
- `src/hypervisor/` — `decision.ts`, `classifier.ts`, `confidence.ts`, `review-classes.ts`. Phase 1 logic: every action queues.
- `src/web/operator/review-queue.tsx` — HTMX-driven UI; routine items batch-approve; sensitive items individual cards.
- `src/jobs/outbound-message.ts` — pg-boss handler that ships approved actions via the right adapter.
- `src/agents/prompts/adversarial-fixtures.json` — adversarial-customer-message fixtures for prompt-injection tests.
- `tests/integration/agents/`, `tests/integration/hypervisor/`, `tests/e2e/inbound-to-approved.test.ts`.

**Tests.**

- Inbound SMS → agent draft visible in queue within 30 seconds (claude-sonnet-4-6 latency).
- Approve → outbound action ships within 5 seconds.
- Edit → operator's edited version ships; the (draft, edit) pair stored as labeled example in events.
- Reject → action dropped; rejection logged.
- Restricted actions (e.g., refund) cannot be approved without a confirm-twice flow.
- Adversarial fixtures: prompt-injection attempts in customer messages do not produce sensitive actions.
- Hypervisor decision test: Phase 1 always queues regardless of confidence.

**Exit criteria.**

- Founder texts the test number → agent drafts → founder approves in browser → customer receives response.
- The review queue UI works on a phone (HTMX served from Hono; no client-side JS framework).
- All adversarial fixtures verified.

**Demo.**

```bash
$ make dev
# (text the reeve number with: "can you book me tuesday at 2?")
[8s] Receptionist: classified intent=book, customer=cust_42
[12s] Scheduler: proposed booking tue 2pm, confidence=0.91
[12.3s] Hypervisor: phase=1, queued for review
$ open http://localhost:8080/queue
[review queue: "Bob: book tue 2pm" — Approve / Edit / Reject]
[click Approve]
[outbound SMS sent in 2.1s]
# (your phone receives: "You're set for Tuesday at 2 PM. Reply C to confirm.")
```

**Gate.** End-to-end Phase 1 working with adversarial-fixture tests passing. Sprint 6 begins.

---

## Sprint 6 — Operator Conversational UI and Configuration (10 working days)

**Goal.** Operator interacts via conversation. On-demand views generate. Configuration is conversational. Morning summary delivers.

**Deliverables.**

- `src/web/operator/chat.tsx` — chat interface (HTMX append-only thread).
- `src/agents/operator.ts` — operator-facing agent role.
- `src/persistence/projections/context-bundle.ts` — graph projection (customer → property → past services → conversations → vendors).
- `src/web/render/customer-profile.tsx`, `financial-summary.tsx`, `anomaly-report.tsx` — on-demand view components, agent-rendered.
- `src/persistence/tenant-policy.ts` — conversational config storage.
- `src/jobs/morning-summary.ts` — scheduled per-tenant at local 6 AM via pg-boss cron.
- Email + chat delivery for morning summary.
- `tests/integration/operator-chat.test.ts`, `morning-summary.test.ts`, `conversational-config.test.ts`.

**Tests.**

- Operator says "show me Bob's account" → renders customer profile within 10 seconds.
- Operator says "stop booking Sundays" → next Sunday booking attempt is blocked by hypervisor with reason.
- Morning summary fires at tenant-local 6 AM (DST-aware) and arrives in operator's email.
- The chat interface renders correctly without client-side JavaScript (HTMX confirmed).

**Exit criteria.**

- Operator can run a day without opening any traditional admin screen.
- Morning summary delivered correctly across DST transition (verified by integration test with explicit time-zone fixtures).
- All operator commands tested produce the expected state changes (subject to hypervisor review).

**Demo.**

```bash
# in chat: "show me Bob Jefferson's account"
[5s] [renders profile: contact, balance, last 5 bookings, last 3 messages]
# in chat: "stop booking Sundays"
[2s] [policy updated: no_sundays=true, queued for review]
[approve in queue]
# (someone tries to book Sunday)
[hypervisor: rejected, reason="no_sundays policy applies"]
# next morning at 6:00 local
[morning summary email arrives]
```

**Gate.** Sprint 7 starts.

---

## Sprint 7 — Imports and Pricing-Model Bootstrap (10 working days)

**Goal.** Operator connects QuickBooks + Stripe; history ingests; agent proposes pricing model from website + invoice history; operator reviews via chat.

**Deliverables.**

- `src/adapters/imports/quickbooks-online.ts` — customer/service/invoice/payment/vendor import; idempotent re-runs.
- `src/adapters/imports/stripe-history.ts` — charge/refund/dispute/customer import; links to QBO via email/phone.
- `src/adapters/imports/csv.ts` — manual CSV upload; column-mapping via chat.
- `src/agents/pricing-bootstrap.ts` — website-scrape agent; proposes structured pricing model.
- `src/web/operator/import-review.tsx` — post-import review screen.
- `tests/integration/imports/qbo-import.test.ts`, `stripe-import.test.ts`, `csv-import.test.ts`, `pricing-bootstrap.test.ts`, `import-idempotency.test.ts`.

**Tests.**

- QuickBooks sandbox import: 247 customers, 1142 services, 89 invoices ingested correctly. Re-import: zero new records.
- Stripe sandbox import: 312 charges, 297 link to QBO customers via email/phone.
- Pricing scrape on a fixture HVAC website: produces structured pricing model with at least 8 service entries.
- CSV import from a fixture file: column-mapping flow works via chat.

**Exit criteria.**

- A complete fresh tenant can be bootstrapped from sandbox QuickBooks + Stripe + a website URL in <30 minutes.
- Pricing model is operator-correctable via chat ("emergency calls are $250 minimum, not $150" updates the model).
- Re-import idempotency verified.

**Demo.**

```bash
# from /onboarding/imports
[OAuth QuickBooks → ingest progress streamed to chat]
[OAuth Stripe → ingest progress streamed to chat]
[Website URL: https://bobsplumbing.example.com → pricing scrape]
[review screen: 247 customers, 1142 services (12 flagged), 89 invoices]
[chat: "Outdoor faucet replacement is $250 plus parts, not $400"]
[pricing model updated; queued for confirmation]
[approve]
```

**Gate.** Sprint 8 begins after a clean bootstrap demo from a fresh tenant.

---

## Sprint 8 — Concierge Launch and Iteration Buffer (15 working days)

**Goal.** Design partner is live in production, in Phase 1, no data-loss incidents, 30 consecutive days. The first 30+ days of labeled training corpus accumulate for v0.5.

**Deliverables.**

- Production Fly deploy (single shared-cpu-2x in design partner's region).
- Production Neon Postgres (Launch tier; verify daily backup + restore).
- Production Plivo number provisioned for design partner; forwarding from their existing line configured.
- Production Stripe Connect (real money flowing).
- Production Anthropic API tier (Tier 2 requested before launch).
- Monitoring: BetterStack uptime, Sentry errors, Fly metrics. Alerts wired per [operations-runbook-skeleton.md](operations-runbook-skeleton.md).
- Concierge-support process: founder responds to design partner within minutes during business hours.
- Bug-bash buffer (1-2 weeks for whatever real usage exposes).
- Weekly check-in cadence with design partner.
- All P1 alert conditions tested by injection (deploy a deliberate failure, verify pager fires).

**Tests.**

- All Sprint 0-7 tests pass against production-config build (no test deltas; production is a deployment of the same code).
- Backup restore tested against production data (one-time, before going fully live).
- All P1 alert conditions verified.
- 30 consecutive days of production logs reviewed; no data-loss events.

**Exit criteria.**

- 30 consecutive production days; zero data-loss incidents.
- Design partner uses reeve daily without falling back to old tools (or, if they do, the reasons are understood and addressable).
- 30+ days of labeled training data (every approve/edit/reject event) accumulated.
- Design partner has signed off in writing that reeve is now their primary operational system.

**Demo.**

```bash
# the demo IS the design partner running their actual business through reeve for 30 days.
# the artifact is their morning-summary email log + the labeled-event-corpus count.
$ make production-stats
production days: 32
data-loss incidents: 0
inbound interactions handled: 1,847
operator approvals: 1,613
operator edits: 198
operator rejects: 36
labeled training corpus size: 1,847 examples
```

**Gate to v0.5.** Do not start v0.5 until: (a) 30 days of clean Phase 1 operation, (b) labeled corpus >= 500 examples, (c) design partner explicitly confirms continued use, (d) no unresolved P1 incidents in trailing 14 days.

---

## Cadence and Review Points

- **Sprint 0**: autonomous. Mostly mechanical. User reviews at the end via the demo.
- **Sprint 1**: pair-style on the schema and RLS specifically. User reviews migrations + property-test setup mid-sprint, then the rest at sprint end.
- **Sprints 2-4**: autonomous; user reviews at sprint boundaries via demo.
- **Sprint 5**: pair-style on agent prompts and hypervisor decision logic. Both are correctness-critical and prompt-engineering decisions benefit from second eyes.
- **Sprints 6-7**: autonomous; user reviews via demo.
- **Sprint 8**: pair-style throughout. Production deploy and concierge support need real-time coordination.

Each sprint has a daily commit cadence (multiple commits per day on active sprints) but a single end-of-sprint review point with the user. If a sprint slips, the user is notified before the originally-planned end date.

## Open Tracking

- Sprint slip is a real risk (per [build-plan.md](build-plan.md) "Realistic timing note"). Each sprint's actual elapsed time is tracked; if any sprint exceeds the estimate by 50%, we pause and replan.
- The "labeled corpus >= 500 examples" gate to v0.5 is a function of the design partner's volume. If their volume is lower than expected (50 daily interactions × 30 days = 1500 events but maybe a quarter are labels), the corpus may take longer than 30 days to accumulate. v0.5 starts when the corpus exists, not on a fixed calendar date.
- Apprentice-prep work (parallel during months 4-7 per [apprentice-generalization.md](apprentice-generalization.md)) is tracked separately from the reeve sprint plan.
