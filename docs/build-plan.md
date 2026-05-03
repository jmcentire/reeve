# Reeve Build Plan

Phased roadmap from empty repo to one paying design partner (v0), through Phase 2 with apprentice training (v0.5), to Phase 3 across most action classes (v1).

Cross-references: [architecture.md](architecture.md), [repo-structure.md](repo-structure.md), [tech-stack.md](tech-stack.md), [risk-register.md](risk-register.md), [test-strategy.md](test-strategy.md), [cost-projection.md](cost-projection.md), [operations-runbook-skeleton.md](operations-runbook-skeleton.md), [onboarding-flow.md](onboarding-flow.md).

## Top-Level Goals and Gates

- **v0 ship gate**: one design partner running end-to-end in Phase 1 for 30 consecutive days with zero data-loss incidents and operator-validated daily reviews.
- **v0.1 ship gate**: a second design partner onboarded without engineering intervention beyond credential provisioning. Operator UX for self-serve signup not required yet — concierge is fine, but the *technical* onboarding flow must run end-to-end without code changes.
- **v0.5 ship gate**: apprentice training pipeline live, Phase 2 active for at least one action class on at least one tenant, correlation tracking visible in the morning summary.
- **v1 ship gate**: Phase 3 active for routine action classes across all live tenants, regression-detection fallback to Phase 2 working, monitoring + alerting + on-call rotation in place.

The gates are blocking. Do not start v0.5 until v0 has 30 days of clean Phase 1 operation. Do not start v1 until v0.5 has demonstrated stable Phase 2 correlation and apprentice training that does not regress.

## Pre-Sprint: Cost-Conscious POC Defaults

Before the first sprint, set the cost rails. The under-$200/month v0 target is real and the plan must respect it.

- Development happens on the founder's local machine. No cloud spend until the design partner goes live.
- When deploying to Fly.io, single small machine in one region. Free Postgres tier (Neon free tier) until volume forces a paid plan.
- Plivo number rental is the only required vendor cost during build (~$1/month per number; provision one for the design partner the week before launch, not earlier).
- Anthropic API spend on the founder's account during build, on the tenant's bill once live.
- Cloudflare R2 free tier for blob storage.
- No paid observability, paid logging, paid uptime monitoring, or paid CI in v0. GitHub Actions free tier + Fly.io built-in metrics + stdout logs are sufficient.

## v0 Sprint Breakdown

Each sprint is two weeks for a solo founder working full-time, four weeks if splitting attention with another company. Eight sprints to v0 ship.

**Realistic timing note**. The 4-6 month full-time figure assumes everything goes smoothly: no extended debugging cycles on Plivo or Stripe sandbox quirks, no vendor API surprises, no design partner pivots. Realistic founder budget should plan for 6-9 months at full-time, longer if attention is split. The kindex node `0937bd2091bb` records this estimate. The sprint-level breakdown below is the optimistic case; budget a 30-50% slip buffer when committing to a launch date with a design partner.

---

### Sprint 0 — Foundations (1 week)

**Goal.** A repository, CI, dev loop, and deployment scaffolding that lets every subsequent sprint ship safely.

**Deliverables.**
- Initialized repository at the structure laid out in [repo-structure.md](repo-structure.md). No vendor SDKs imported in domain core.
- `make dev` brings up local Postgres, the API server, the worker, and the operator UI. Hot reload works.
- GitHub Actions CI on every push: type-check, lint, unit tests, integration tests against a real Postgres in a service container.
- `make deploy-staging` deploys to a Fly.io app in a single region. Staging Postgres on Neon free tier. Domain `staging.reeve.tools` routed via Cloudflare.
- Bare-bones one-page marketing site at reeve.tools with a "talk to us" form. Cloudflare Pages, plain HTML.

**Exit criteria.**
- A trivial endpoint deploys to staging and is reachable via `staging.reeve.tools`.
- CI runs in under 5 minutes and is green.
- The dev loop from `code change → save → test pass` is under 30 seconds.

**Integration touchpoints.** None yet.

**You will know this works when** you can clone the repo on a different machine, run `make dev`, and have a working local environment in under 10 minutes.

---

### Sprint 1 — Persistence and Tenant Isolation (2 weeks)

**Goal.** The relational source of truth, the event log, and bulletproof tenant isolation. This is the foundation. Get it wrong and every subsequent sprint pays for it.

**Deliverables.**
- Postgres schema (migrations) for: `tenants`, `operators`, `customers`, `conversations`, `messages`, `bookings`, `services`, `invoices`, `invoice_lines`, `payments`, `vendors`, `events`, `actions`, `signet_vault_refs`. `tenant_id` on every business table.
- Postgres row-level security enabled on every business table. RLS policy: queries must set `app.current_tenant_id` session variable; rows where `tenant_id <> app.current_tenant_id` are not returned.
- Exclusion constraint on `bookings` preventing time-slot overlap per resource per tenant (`EXCLUDE USING gist (resource_id WITH =, tenant_id WITH =, time_range WITH &&)`).
- Append-only event log: trigger on every insert/update/delete in business tables emits an event row. `events` table has no UPDATE/DELETE permission for the application role.
- Tenant lifecycle code: create tenant, attach operator, archive tenant. Idempotent.
- Test suite covering: RLS leaks (queries without tenant context fail), double-booking concurrency, event log immutability, tenant archive does not affect other tenants.

**Exit criteria.**
- A query without `app.current_tenant_id` set fails with a clear error.
- Two concurrent booking inserts for the same time slot — one succeeds, one fails with a constraint violation (verified in a concurrency test).
- The event log table cannot be modified by the application role (verified by an integration test that attempts UPDATE and expects PERMISSION DENIED).

**Integration touchpoints.** None external yet. Internally, every subsequent sprint depends on this.

**You will know this works when** you can run a property-based test that interleaves operations across two tenants and the data never crosses.

---

### Sprint 2 — Auth, Operator Accounts, and Capability Stubs (2 weeks)

**Goal.** An operator can sign up, log in, and the system has a place to store their credentials and capabilities. Full Signet integration is deferred to v0.1; for v0 we use a simple in-database vault with environment-key encryption.

**Deliverables.**
- Operator signup, login, session management. Magic-link email auth (no passwords in v0). Sessions stored in Postgres.
- Tenant creation flow: signup creates a tenant + an operator + an empty Signet-stub vault.
- Signet stub: a `signet_vault` table per tenant, encrypted-at-rest credentials for OAuth tokens, API keys, etc. Application code requests credentials via a thin abstraction that will be swapped for real Signet calls in v0.1.
- Google OAuth flow (Calendar + Gmail scopes). Tokens stored in the Signet stub. Refresh handled.
- Stripe Connect Express onboarding flow. The operator clicks a link, completes Stripe's KYC on stripe.com, and returns to reeve with a connected account ID stored in the Signet stub. We never see Stripe's own KYC fields.
- QuickBooks Online OAuth flow (read scope). Optional during signup.

**Exit criteria.**
- An operator can sign up via reeve.tools and end up with a tenant ready to receive credentials.
- OAuth flows for Google and QuickBooks complete and tokens persist + refresh.
- A Stripe Connect Express account links and the Connect account ID is stored.
- The Signet stub abstraction has a documented interface that matches the real Signet API surface so the swap in v0.1 is mechanical.

**Integration touchpoints.** Google OAuth, QuickBooks OAuth, Stripe Connect onboarding. All sandbox keys.

**You will know this works when** an operator can self-serve through signup → Google OAuth → Stripe Connect onboarding and end up with a tenant that has all credentials ready, in under 20 minutes total.

---

### Sprint 3 — Telephony Adapter and Inbound Channel (2 weeks)

**Goal.** A customer can call or text the tenant's reeve number, and the message lands in the conversations table associated with the right customer record (or a newly-created one).

**Deliverables.**
- Plivo telephony adapter implementing the `Telephony` interface defined in [repo-structure.md](repo-structure.md). Voice + SMS.
- Per-tenant Plivo subaccount provisioning: when a tenant signs up, we automatically create a subaccount under our master Plivo account and provision a phone number.
- Inbound voice webhook: Plivo posts call audio + transcript URL; we ingest into Postgres + R2; we route to the agent (which in Sprint 5 will queue a draft response for review).
- Inbound SMS webhook: Plivo posts the message; we ingest, identify the customer (by phone), append to the `conversations` table.
- Customer dedup logic: incoming phone matches existing customer → append to their conversation; no match → create new customer record.
- Outbound SMS send via Plivo (will be used in Sprint 5 for agent-drafted responses).
- Twilio fallback adapter, behind a feature flag. Not exercised in v0 but the interface must compile and have a passing contract test against Twilio sandbox.

**Exit criteria.**
- A real SMS to the provisioned number lands in the `conversations` table within 5 seconds.
- A real voice call records and the transcript appears in the conversation thread.
- Two SMS from the same number go to the same conversation; a SMS from a new number creates a new customer + conversation.
- Adapter contract tests pass against both Plivo sandbox and Twilio sandbox.

**Integration touchpoints.** Plivo (master account + per-tenant subaccount). Twilio (fallback, contract-test only). R2 (call recording storage).

**You will know this works when** the founder texts the design partner's reeve number from their personal phone and the message appears in the operator's review queue within 5 seconds, attributed to the right customer.

---

### Sprint 4 — Email, Calendar, and Cross-Channel Customer Dedup (2 weeks)

**Goal.** Email and calendar events flow into the same conversation timeline as SMS and voice. The same human contacting the tenant via different channels resolves to one customer record.

**Deliverables.**
- Gmail adapter: Pub/Sub-based push notifications for new mail, parsing into the `messages` table. Outbound send via the Gmail API.
- Google Calendar adapter: webhook for event create/update/delete, sync into the `bookings` table. Outbound: agent can create / reschedule / cancel events.
- Customer dedup across channels: same email + same name → same customer; phone match → same customer; both phone and email new → new customer. Operator can manually merge or split records via the conversational UI in a later sprint.
- Conversation thread is customer-keyed: the same Bob calling and texting and emailing produces one timeline, channel-annotated.

**Exit criteria.**
- An email to the tenant's connected Gmail address lands in the conversation thread within 60 seconds.
- A calendar event created in Google Calendar appears in the `bookings` table.
- A booking created via the agent (in Sprint 5) writes to Google Calendar and appears for the operator there too.
- Cross-channel dedup is tested with a fixture: same human contacts via three channels and ends up as one customer.

**Integration touchpoints.** Gmail Pub/Sub, Gmail API, Google Calendar API + webhook.

**You will know this works when** you can email the design partner's connected Gmail and the message arrives in the same conversation thread as your text from Sprint 3, attributed to the same customer.

---

### Sprint 5 — Agent Loop, Hypervisor, and Review Queue (2 weeks)

**Goal.** Inbound messages produce agent-drafted responses; the hypervisor queues them all for operator review (Phase 1); the operator reviews via a minimal interface and the response ships.

**Deliverables.**
- Stateless agent loop: a worker job processes the next unprocessed inbound message, builds a context bundle (customer record + conversation history + relevant bookings/invoices), calls Claude with the appropriate role prompt, emits a proposed action.
- Functional roles as separate prompt+tool configurations (not separate agents): Receptionist, Scheduler, Pricing, Collections, Summarizer. Each is a function over (state slice, intent) → proposed action.
- Hypervisor: receives proposed action, computes a confidence score (in v0 just the model's self-reported confidence), determines review class (routine / standard / sensitive / restricted), in Phase 1 always queues for review.
- Review queue UI: minimal web page listing pending actions for the operator, each with the proposed message + the context the agent saw + Approve / Edit / Reject buttons. Routine-class items (appointment confirmations, simple FAQ replies) are grouped at the top with a single "Approve all (12)" affordance to mitigate review-queue fatigue for high-volume tenants. Sensitive and standard-class items remain individual cards.
- Action shipping: on approve, the action executes (sends SMS, books calendar event, etc.). On edit, the operator's edited version ships and is logged as a labeled training example. On reject, the action is dropped and the rejection is logged.

**Exit criteria.**
- An inbound SMS triggers a draft response from the agent within 30 seconds, visible in the review queue.
- The operator can approve, edit, or reject from the review queue, and the resulting outbound action ships within 5 seconds of approval.
- Every approve/edit/reject is recorded in the `events` table with full provenance.
- Restricted actions (account closure, data export, capability grant) cannot be approved without an additional confirmation step.

**Integration touchpoints.** Anthropic API, Plivo (outbound SMS), Gmail (outbound email), Google Calendar (booking writes).

**You will know this works when** the founder texts the design partner's number with a realistic customer question, the agent drafts a response, the founder reviews it, approves, and the customer receives the response — all via reeve, end-to-end.

---

### Sprint 6 — Operator Conversational UI and Configuration (2 weeks)

**Goal.** The operator interacts with reeve via conversation. They can ask questions ("how is Bob's account?") and issue instructions ("stop booking Sundays"). The chat UI plus the review queue plus the morning summary are the only persistent screens.

**Deliverables.**
- Conversational UI for the operator: web-based chat interface, also accessible via SMS (operator's personal number → reeve → operator-facing agent). Voice interface deferred to v0.1.
- Operator-facing agent: a separate agent role with broader capabilities — read access to all tenant state, write access to configuration via natural-language commands subject to hypervisor review classes.
- On-demand report generation: the operator-facing agent can generate ad-hoc views (customer profiles, financial summaries, anomaly reports) by querying state and rendering. Rendering is markdown-in-chat for v0; richer formats in v0.1.
- Configuration via conversation: "stop booking Sundays" updates the tenant's policy table; "raise emergency fee to $200" updates the pricing rules; "this customer is a VIP, prioritize them" annotates the customer record. Each is queued in the review queue if it crosses a sensitive threshold.
- Morning summary: scheduled job at tenant-local 6 AM, generates a digest of yesterday's events + today's calendar + open review items, delivers via email + chat.

**Exit criteria.**
- Operator asks "how does the Jefferson account look?" via chat and gets a coherent rendered profile within 10 seconds.
- Operator says "stop booking Sundays" and the next attempt to book a Sunday is blocked by the hypervisor (with explanation) until reviewed.
- Morning summary arrives in the operator's email at the configured local time.

**Integration touchpoints.** Anthropic API (heavier usage; this is the operator's primary interface).

**You will know this works when** the design partner can ask reeve questions about their business in plain English and get useful answers without ever opening a "customers" or "settings" screen — because those don't exist.

---

### Sprint 7 — Imports and Pricing-Model Bootstrap (2 weeks)

**Goal.** The design partner can connect their existing QuickBooks Online and Stripe accounts and have their historical customers, services, invoices, and payments ingested. The agent uses this history to bootstrap a pricing model that the operator reviews and corrects.

**Deliverables.**
- QuickBooks Online importer: customers, items (services), invoices, invoice lines, payments, vendors. Idempotent re-runs.
- Stripe importer: customers, charges, refunds, disputes, subscriptions if any. Maps Stripe customers to QBO customers via email/phone.
- Manual CSV upload flow: customers and bookings via CSV, operator-friendly column mapping (operator can map "Customer Name" in their CSV to the customer field via the chat interface).
- Website pricing scrape: the agent reads the operator's website (URL collected at signup), extracts services and prices, proposes a pricing model. Operator reviews and corrects via the chat interface.
- Post-import review UX: "we found 247 customers, 1,142 past services, 89 outstanding invoices. Review before going live." One-click confirm, per-record flag-for-review option.

**Exit criteria.**
- Connecting QuickBooks Online to a sandbox tenant ingests the test fixtures correctly.
- Connecting Stripe to a sandbox tenant ingests the test fixtures correctly and links to the QBO customers.
- The pricing-model bootstrap runs end-to-end on the design partner's website + invoice history and produces a draft the operator can correct.
- A re-import does not duplicate records (idempotency verified).

**Integration touchpoints.** QuickBooks Online API, Stripe API, the Anthropic API for the website-scrape agent.

**You will know this works when** the design partner can connect their actual QuickBooks and Stripe and end up with a pre-populated reeve tenant in under 30 minutes total, with the pricing model already 70-80% correct.

---

### Sprint 8 — Concierge Launch and Iteration Buffer (3 weeks)

**Goal.** The design partner is live in production, running their entire customer communication through reeve in Phase 1 mode, for at least 30 days with no data-loss incidents.

**Deliverables.**
- Production deployment to a single Fly.io machine in the design partner's region. Production Postgres on Neon (paid tier or kept on free, depending on volume).
- Production Plivo number provisioned and call-forwarded from the design partner's existing number (or as a parallel number for soft-launch testing).
- Production Stripe Connect connection live (real money flowing).
- Concierge support for the first 30 days: the founder is the operator's first line of support, responding to questions and bugs within hours.
- Weekly check-in with the design partner: what worked, what was confusing, what broke, what needs adjusting.
- A bug bash buffer: 1-2 weeks of pure iteration on whatever the design partner's actual usage exposes.

**Exit criteria.**
- 30 consecutive days in production with zero data-loss incidents.
- Operator is using the system daily without falling back to their old tools (or, if they are, you understand why and have a path to fix it).
- The design partner has signed off in writing that reeve is now their primary operational system.
- The founder has at least 30 days of labeled training data in the event log (every approve/edit/reject) — this is the seed corpus for the apprentice in v0.5.

**Integration touchpoints.** Production versions of all of the above.

**You will know this works when** the design partner sends you a text saying "I haven't logged into Jobber/QuickBooks/whatever in two weeks; everything goes through reeve now."

---

## v0.1 — Hardening for Tenant Two (4-6 weeks after v0)

The v0 build is intentionally concierge-heavy. v0.1 makes onboarding tenant two possible without the founder rebuilding parts of the system.

- Replace the Signet stub with real Signet integration. The interface is unchanged; only the implementation moves.
- Self-serve signup flow: the smooth path documented in [onboarding-flow.md](onboarding-flow.md), end-to-end without engineering intervention.
- Per-tenant configuration UI extensions: the operator-facing agent gains the ability to configure additional review classes, customize the morning summary, set tenant-local timezone and language.
- Production observability: structured logs to a managed log store (axiom.co or similar low-cost), uptime monitoring (Better Stack free tier or similar), error tracking (Sentry free tier).
- Data retention policy and GDPR/CCPA deletion request handling (operator-as-controller, reeve-as-processor; details in [operations-runbook-skeleton.md](operations-runbook-skeleton.md)).
- Tenant migration tooling: export-tenant-data and import-tenant-data scripts in case a tenant churns or wants their data.

**Exit criteria.** A second design partner, in a different vertical, completes the smooth-path onboarding without the founder writing any code beyond credential provisioning.

---

## v0.5 — Phase 2 with Apprentice Integration (3-4 months after v0.1)

This is when reeve integrates with the existing apprentice framework as an HTTP sidecar service. The detailed design is in [apprentice-generalization.md](apprentice-generalization.md); this section summarizes the work for the build-plan timeline.

Pre-work during v0 stabilization (months 4-7, parallel with v0):
- Validate apprentice's `/v1/run` endpoint supports external-evaluation mode (both responses provided, apprentice scores via custom evaluator). If not, submit upstream PR to apprentice repo.
- Prototype the custom edit-distance evaluator plugin and verify apprentice loads it correctly.
- Verify apprentice's task-registry handling at scale (many `${tenantId}:${actionClass}` skills).
- Verify PII tokenization behavior is compatible with reeve's labeled examples (or configure to disable, since reeve handles PII at its own boundary).

v0.5 sprint (months 7-11):
- Deploy apprentice service alongside reeve on Fly.io (separate process or separate machine).
- Implement `src/apprentice/client.ts` against apprentice's HTTP API — replaces the v0 `claude-only.ts`. Methods: `submitLabeledExample`, `getPhaseState`, `recordCorrelationPair`, `regressPhase`.
- Reeve's hypervisor begins consulting apprentice for phase state per `(tenant, action_class)`.
- Phase 2 mechanics: agent draft generated; operator approves (Phase 1 behavior unchanged); the (agent_draft, operator_final) pair is sent to apprentice for correlation tracking.
- Correlation visibility in the morning summary: "Your scheduling assistant agreed with you 87% of the time last week. Pricing 62%. Collections 91%." Threshold-crossing triggers an operator-confirmed Phase 3 promotion offer.
- Note: apprentice's local-model machinery is NOT activated in v0.5. The "apprentice" is Claude with progressive prompt-engineering and few-shot from the labeled corpus. Local SLM activation is a v1+ lever once per-tenant corpus size justifies fine-tuning costs.

**Exit criteria.** At least one tenant has at least one action class running in Phase 2 with stable correlation above the graduation threshold for 30 consecutive days. Apprentice service is deployed and integrated with operational monitoring in [operations-runbook-skeleton.md](operations-runbook-skeleton.md).

### v0.5.5 — Few-shot in-context demonstrations for the receptionist

A small enhancement that closes the inner loop: feed past operator corrections back as in-context demonstrations on the next draft.

**Motivation.** AdaptAgent (Verma et al., JPMorgan AI Research, 2024) shows that 1–2 multimodal in-context demonstrations boost task success rate 3–7% absolute / 21–66% relative on unseen websites and domains, with gains saturating around 5 examples. Reeve has been collecting `(input, agent_draft, operator_final)` triples in the `actions` table since v0; v0.5 surfaces them via apprentice's correlation tracker but doesn't yet feed them back into the next draft. This slice does.

**Mechanism.**

1. New `src/persistence/demonstrations.ts` query: `getRelevantDemonstrations(tenantId, actionClass, n=2)` returns the most-recent N approved-or-edited actions for this `(tenant, action_class)` as `{ input, finalOutput }` pairs.
2. The receptionist's prompt builder (`src/agents/receptionist.ts`) inlines them in the user-context block as example turns when present. No demos → no change (cold-start path stays identical).
3. The simulation harness's vertical-gate scenarios extend to verify a "with prior demos" variant: same inbound, but the receptionist's previous correct outputs precede the test message. Confirms ICL doesn't break the vertical safety gates and ideally improves draft fidelity to operator style.

**Operational defaults from the paper.**
- `n=2` by default. Gains saturate by `n=5`; prompt cost grows linearly.
- Most-recent first, deduplicated by input shape so we don't over-fit to one customer's pattern.
- Demonstrations are tenant-scoped — never share signal across tenants in v0.5.5. Cross-tenant demonstration sharing is a v2 deferred decision.

**Exit criteria.** ICL active behind a per-tenant flag for at least one design partner. Correlation-metric improvement measurable on apprentice's status report (the EMA score for that tenant's action class trends up after enabling).

**Deferred from this slice (justification in the AdaptAgent paper but out of scope for v0.5.5):**
- **Multimodal demonstrations** — the paper shows visual-snapshot + HTML demos beat text-only by ~1–4% absolute. Reeve's email-with-attachment and voicemail-with-image paths don't exist yet; multimodal ICL waits for those channels to land.
- **Meta-learning / FOMAML on the apprentice side** — the paper validates first-order MAML over full MAML. Lands when apprentice activates local-SLM fine-tuning, post-v1.
- **Cross-tenant hybrid data-selection** — the paper's intra-website + inter-website hybrid strategy is the validated recipe for cross-domain generalization. Lands with the v2 cross-tenant signal flow.

---

## v0.6 — World-Context Connectors + Operator Ticketing (1-2 months after v0.5)

A small but high-leverage slice: stop faking what we can cheaply look up, and give operators a place to track work that isn't an action proposal.

### World-context connectors (`src/adapters/world/`)

The hypervisor's vertical-specific gates currently rely on the operator-stated tenant timezone, scripted weather assumptions, and customer-provided addresses without verification. Adding five lightweight read-only adapters closes those gaps without touching the agent's tool catalog. Each is a single-file adapter behind a small interface, mocked in tests, real in production.

1. **Geocode + Places** — Google Maps Platform (Geocoding + Places APIs). Inputs: free-text address from a customer message. Outputs: lat/lng, normalized address, business-hours hint, place id. Used by: receptionist (does this address exist?), scheduler (route-cluster math for mobile verticals), hypervisor (TCPA quiet-hours uses local time at the customer address, not just the tenant timezone).
2. **Weather** — NOAA + OpenWeather. Inputs: lat/lng + date. Outputs: forecast summary (temp range, precipitation probability, severe-weather flag). Used by: painting / pest-control / mobile-detailing / landscaping vertical gates (currently scripted-flag matches; this makes the policy real).
3. **Holidays + business calendars** — Nager.Date (free) + Calendarific (paid for completeness). Inputs: country/region, date. Outputs: holiday name, observance type, business-day boolean. Used by: TCPA quiet-hours gate, recurring-reminder scheduling, scheduler (skip Christmas Day proposals).
4. **Time zones + working hours** — IANA tz database (built-in to Node.js Intl) + tenant configuration. Inputs: lat/lng or address. Outputs: IANA tz name, current local time. Used by: TCPA quiet-hours gate, after-hours surcharge math.
5. **People + company enrichment** — Apollo + People Data Labs (B2B operators only — opt-in, off by default for solo-residential operators). Inputs: customer email or phone. Outputs: enriched record (title, company, employee count, industry). Used by: receptionist (commercial-vs-residential disposition), scheduler (B2B account treatment).

Each adapter is keyed on the tenant id (per-tenant rate-limit budget) and mocked in tests. Vendor SDKs live in `src/adapters/world/<source>/`; the domain layer sees a typed result, not the SDK.

Simulation-harness extension: vertical gate scenarios that currently match scripted strings ("rain", "70% chance") get rewritten to use real (or recorded) weather lookup. Scenarios pass if the architecture's response to the *real* lookup result is correct, not if the string matches a scripted regex.

### Operator ticketing system (`src/persistence/tickets.ts`, `src/web/tickets/*`)

Today the operator's review queue is action-shaped — every item is a draft the agent proposed. But operators have work that isn't a draft: "follow up with customer X next Tuesday," "order more parts before Friday's job," "renew TCPA consent for these five customers by month-end," "schedule inspection for the duplex on Maple in 90 days."

Two paths considered:

- **Build our own.** A `tickets` table tied to (tenantId, customerId?, actionId?) with status (open / in-progress / done / cancelled), priority (low/med/high), due-date, owner (operator / journeyman / apprentice). Operator UI shows tickets alongside the review queue. The receptionist agent gains a `propose_ticket` tool that creates a ticket when a customer message reveals follow-up work that isn't a draftable reply ("can you remind me about this in 6 months"). Cost: roughly 1 sprint of work; no recurring SaaS cost.
- **Integrate with Linear / Trello / similar.** OAuth into the operator's existing tool, write tickets there, read them back via the operator UI as an embedded view. Cost: integration sprint per tool; recurring per-seat fee on the operator's subscription. Doesn't help operators who don't have Linear (most small-service-business operators don't).

**Decision: build our own.** The SMB operator is unlikely to already have Linear; introducing a recurring SaaS dependency violates the "lean unit economics" thesis. The ticket entity is small (15-20 columns), the operator UI is one page (table + create form + detail view), and the receptionist's `propose_ticket` tool is a 30-line addition. Future versions can add a `connect_linear` adapter for B2B operators who do have Linear, but day-one is the home-grown version.

Ticket-related events join the existing event log: `ticket_created`, `ticket_assigned`, `ticket_completed`, `ticket_cancelled`. Apprentice trains on operator ticket-completion patterns the same way it trains on action-disposition patterns — eventually the apprentice can auto-propose ticket completion or ticket creation per learned operator preferences.

### Exit criteria

- All five world-context adapters land with contract tests + integration tests against a vendor sandbox.
- At least 3 vertical-gate scenarios in the simulation harness rewritten to use real or recorded vendor data.
- Tickets entity ships with create / list / view / complete / cancel UI in the operator surface, plus the `propose_ticket` agent tool.
- One design partner uses the ticketing UI for at least 30 days; ticket-completion events feed the apprentice correlation metric the same way action-disposition events do.

---

## v1 — Phase 3 Across Most Action Classes (6-9 months after v0.5)

- Phase 3 mechanics: routine and standard review classes ship without per-action review when confidence is above threshold. Sensitive and restricted classes still queue. Spot-check sampling continues at a per-class rate.
- Regression-detection fallback: if correlation in a Phase-3 class drops below the threshold for a rolling window, automatic fallback to Phase 2 with operator notification.
- Monitoring + alerting: per-tenant phase state and correlation regressions become first-class metrics. PagerDuty or equivalent rotation for production incidents. SLOs on inbound webhook latency, outbound message latency, and review-queue throughput.
- On-call rotation: addressed in [operations-runbook-skeleton.md](operations-runbook-skeleton.md). At v1 the founder cannot be solo on-call any longer.
- Documented data retention, audit, GDPR/CCPA, and incident response procedures, signed-off DPA template ready for legal review by tenants.

**Exit criteria.** All live tenants have at least Phase 3 active for routine action classes, no unresolved Phase-2-fallback regressions, on-call rotation documented and tested, average operator daily review burden under 15 minutes per tenant.

---

## v2 (Deferred — Not Planned, Tracked Only)

These are explicitly deferred. They become candidates after v1 ships and the business is stable.

- Self-hostable reference implementation. Same codebase as the SaaS, deployment configuration only. Targets the Packt book audience and high-trust operators (escort booking, certain medical, anyone where data sovereignty is non-negotiable).
- Multi-business operators: one operator manages multiple tenants from one login.
- Internal staff coordination: tenant employees as principals with scoped capabilities.
- Inventory management beyond simple item lists.
- Cross-tenant aggregate signal flows for cold-start mitigation ("operators in this geography typically charge X for Y").
- Additional channels: Instagram DM, WhatsApp, Microsoft 365 (Outlook + Teams).
- Additional importers: ServiceTitan, Jobber, Housecall Pro, Square Appointments.

---

## Cross-Document References

- [risk-register.md](risk-register.md) — risks per sprint and at each gate.
- [test-strategy.md](test-strategy.md) — what testing each sprint requires before exit.
- [onboarding-flow.md](onboarding-flow.md) — Sprints 2 + 7 + 8 deliverables expand the onboarding flow.
- [cost-projection.md](cost-projection.md) — verifies the under-$200/month v0 target sprint by sprint.
- [operations-runbook-skeleton.md](operations-runbook-skeleton.md) — pre-launch checks before Sprint 8.
