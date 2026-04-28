# Reeve Repo Structure

Proposed directory layout and module boundaries. Reflects the architecture in [architecture.md](architecture.md) and the build sequence in [build-plan.md](build-plan.md).

## Top-Level Layout

```
reeve/
├── docs/                  # planning docs and architecture (this directory)
├── src/                   # application source
├── db/migrations/         # Postgres migrations (raw SQL, dbmate-managed, timestamp-prefixed)
├── db/schema.sql          # schema snapshot (dbmate writes on every migrate)
├── tests/                 # unit, integration, e2e
├── ops/                   # Fly.io config, docker, scripts, deployment
├── marketing/             # one-page reeve.tools static site
├── package.json
├── tsconfig.json
├── Makefile
├── .github/workflows/     # CI
├── CLAUDE.md              # project-specific guidance for Claude
├── README.md
└── REVIEW.md              # automated-code-review prompts (per global CLAUDE.md)
```

## src/ — Module Boundaries

The domain core imports zero vendor SDKs. Adapters wrap vendor SDKs and expose interface-conformant types. The web and jobs layers wire everything together.

```
src/
├── domain/                # pure domain logic; no vendor SDKs, no I/O
│   ├── customer/          # types, dedup logic, merge/split
│   ├── conversation/      # types, channel-tagging, threading
│   ├── booking/           # types, time-range invariants, status
│   ├── service/           # types, freeform description, pricing tags
│   ├── invoice/           # types, line items, settlement
│   ├── payment/           # types, application to invoices
│   ├── vendor/            # types, cost linkage
│   ├── event/             # event types and constructors
│   ├── action/            # proposed-action types, review classes
│   ├── tenant/            # tenant + operator types
│   └── index.ts           # public re-exports
│
├── adapters/              # one subdirectory per external concern
│   ├── telephony/
│   │   ├── interface.ts   # Telephony interface (provider-agnostic)
│   │   ├── plivo.ts       # primary
│   │   ├── twilio.ts      # fallback
│   │   └── tests/         # contract tests against sandboxes
│   ├── email/
│   │   ├── interface.ts
│   │   └── gmail.ts
│   ├── calendar/
│   │   ├── interface.ts
│   │   └── google.ts
│   ├── payments/
│   │   ├── interface.ts
│   │   └── stripe-connect.ts
│   └── imports/           # historical-data ingest adapters
│       ├── interface.ts
│       ├── quickbooks-online.ts
│       ├── stripe-history.ts
│       ├── google-calendar-history.ts
│       └── csv.ts
│
├── agents/                # functional roles, stateless
│   ├── orchestrator.ts    # routes inbound to roles; never makes decisions itself
│   ├── receptionist.ts    # intent classification, customer identification, routing
│   ├── scheduler.ts       # booking/rescheduling/cancellation
│   ├── pricing.ts         # quote generation against historical model
│   ├── collections.ts     # outstanding payments, dunning
│   ├── summarizer.ts      # morning summary, end-of-day recap
│   ├── operator.ts        # operator-facing agent (chat interface, on-demand views)
│   └── prompts/           # role prompt templates; one file per role
│       ├── receptionist.md
│       ├── scheduler.md
│       └── ...
│
├── hypervisor/            # gates every action: ship | queue | reject
│   ├── classifier.ts      # action → review class
│   ├── confidence.ts      # confidence scoring
│   ├── decision.ts        # the gate function
│   └── review-classes.ts  # routine | standard | sensitive | restricted definitions
│
├── signet/                # capability and credential layer
│   ├── interface.ts       # Signet client interface
│   ├── stub.ts            # v0: in-database vault, env-key encryption
│   └── client.ts          # v0.1+: real Signet HTTP client
│
├── apprentice/            # apprentice integration
│   ├── interface.ts       # Teacher/Apprentice interface
│   ├── claude-only.ts     # v0: every call goes to Claude
│   └── client.ts          # v0.5+: apprentice service HTTP client
│
├── persistence/           # Postgres + pgvector + event log
│   ├── pool.ts            # connection pool
│   ├── tenant-context.ts  # sets app.current_tenant_id session var; queries without it fail
│   ├── customers.ts       # CRUD + dedup queries
│   ├── conversations.ts
│   ├── bookings.ts        # respects exclusion constraint
│   ├── invoices.ts
│   ├── payments.ts
│   ├── events.ts          # append-only; UPDATE/DELETE not granted to app role
│   ├── actions.ts         # proposed actions and their dispositions
│   ├── projections/       # graph projection layer
│   │   ├── context-bundle.ts  # "what do I know about Bob's roof job?"
│   │   └── morning-digest.ts
│   ├── vector/            # pgvector queries
│   │   └── semantic-recall.ts
│   └── tests/
│
├── web/                   # HTTP layer (Hono); content-negotiated HTML/JSON
│   ├── server.ts          # Hono app, middleware stack
│   ├── auth/              # magic-link signup/login, session middleware
│   │   ├── routes.tsx
│   │   └── middleware.ts
│   ├── webhooks/          # inbound from external services
│   │   ├── plivo.ts
│   │   ├── gmail.ts
│   │   ├── google-calendar.ts
│   │   ├── stripe.ts
│   │   └── quickbooks.ts
│   ├── operator/          # operator-facing routes (HTML for browser, JSON for agents)
│   │   ├── chat.tsx           # the conversational interface
│   │   ├── review-queue.tsx   # pending agent actions; HTMX-driven
│   │   ├── summary.tsx        # morning summary view
│   │   └── on-demand.tsx      # routes the agent renders into in response to questions
│   ├── api/               # programmatic API surface (JSON-only)
│   │   ├── tenant.ts
│   │   ├── customers.ts
│   │   ├── bookings.ts
│   │   └── events.ts
│   ├── render/            # JSX components for server-side rendering
│   │   ├── layout.tsx
│   │   ├── chat-message.tsx
│   │   ├── review-card.tsx
│   │   └── customer-profile.tsx
│   └── public/            # static assets served as-is
│       ├── styles.css         # tailwind static build OR Tailwind CDN reference
│       ├── htmx.min.js        # HTMX (~14kb)
│       └── reeve.svg
│
├── jobs/                  # pg-boss job handlers; scheduled and triggered
│   ├── inbound-message.ts # processes one inbound message → agent → hypervisor → action
│   ├── outbound-message.ts# ships an approved action via the right adapter
│   ├── morning-summary.ts # scheduled per-tenant at local 6 AM
│   ├── reminders.ts       # outbound reminders, follow-ups
│   └── imports/           # ingest job runners
│
├── observability/         # logs, metrics; minimal in v0
│   ├── logger.ts          # structured stdout logger
│   ├── metrics.ts         # placeholder; expand in v1
│   └── correlation.ts     # request and event correlation IDs
│
└── config/
    ├── env.ts             # typed environment variable parser
    └── constants.ts
```

## Module Dependency Rules

These rules are enforced via a lint check (eslint-plugin-import or equivalent). Violations fail CI.

- `domain/` imports nothing from `adapters/`, `web/`, `jobs/`, `persistence/`, `agents/`, `hypervisor/`, `signet/`, `apprentice/`. Pure logic only.
- `adapters/` imports only from `domain/` and external SDKs. Adapters expose interfaces that take and return domain types.
- `persistence/` imports from `domain/` and the pg client. Never imports from `adapters/`, `agents/`, `hypervisor/`, `web/`, `jobs/`.
- `signet/` and `apprentice/` import from `domain/` only. They are infrastructure clients with their own interfaces.
- `agents/` imports from `domain/`, `persistence/` (read-only via projections), `signet/` (capability requests), and `apprentice/`. Never from `adapters/` or `web/`.
- `hypervisor/` imports from `domain/`, `signet/`, `persistence/` (event log writes only). Decides ship/queue/reject; does not perform the action.
- `jobs/` imports from `domain/`, `persistence/`, `agents/`, `hypervisor/`, `adapters/`. The job glue.
- `web/` imports from `domain/`, `persistence/`, `agents/` (operator-facing agent for chat), `jobs/` (to enqueue work). Never imports adapters directly.

The dependency graph has no cycles. Validated by a CI step.

## Apprentice and Signet Consumption

Both apprentice (`~/Code/apprentice`, Python) and Signet (`~/Code/signet`, Rust) are external services consumed over HTTP. Reeve does not link against them as libraries.

- **Signet**: deployed as a separate Fly.io app or run as a sidecar process on the same Fly machine for v0. Reeve's `src/signet/client.ts` (v0.1+) is a thin HTTP client. The v0 stub (`src/signet/stub.ts`) implements the same interface against a Postgres-backed encrypted vault.
- **Apprentice**: not used in v0 (every call is Claude). v0.5 stands up an apprentice service per-tenant or shared across tenants (TBD as part of the apprentice generalization work). Reeve's `src/apprentice/client.ts` is an HTTP client with the same interface as `claude-only.ts` so the swap is transparent to agents.

The interfaces in `src/signet/interface.ts` and `src/apprentice/interface.ts` are the canonical contracts. Stub and real implementations conform.

## Migrations Layout

```
db/
├── migrations/                                # dbmate-managed, raw SQL files
│   ├── 20260427210000_extensions.sql
│   ├── 20260427210100_tenant_context_function.sql
│   ├── 20260427210200_tenants_and_operators.sql
│   ├── 20260427210300_signet_vault_stub.sql
│   ├── 20260427210400_customers.sql
│   └── ...                                    # subsequent migrations as Sprint 1+ progresses
└── schema.sql                                 # snapshot dump, regenerated on every migrate
```

Migrations are forward-only. Rollbacks are handled by writing a new forward migration; the `migrate:down` blocks exist for completeness but the operating model is forward-only. Each migration is wrapped in a transaction by dbmate.

Migration tool: `dbmate` (native binary, `brew install dbmate`). Plain SQL files. AI-readable. The `db/schema.sql` snapshot is committed and is authoritative for "what the database looks like right now."

## Tests Layout

```
tests/
├── unit/                  # mirrors src/ structure; pure logic tests
│   ├── domain/
│   ├── hypervisor/
│   └── agents/            # tests against mocked Claude responses
├── integration/           # hits real Postgres in CI; no mocked DB
│   ├── persistence/       # RLS, exclusion constraints, event log immutability
│   ├── adapters/          # contract tests against sandboxes (Plivo, Twilio, Stripe)
│   ├── webhooks/          # full webhook → state mutation paths
│   └── jobs/              # job runner integration
├── e2e/                   # full operator journeys
│   ├── signup-and-onboard.test.ts
│   ├── inbound-sms-to-approved-response.test.ts
│   └── operator-conversational-config.test.ts
├── chaos/                 # v1; postponed in v0
└── fixtures/
    ├── quickbooks-online/ # canned API responses
    ├── stripe/
    └── plivo/
```

Test details (what each layer tests, real vs. fake dependencies, fixture management) in [test-strategy.md](test-strategy.md).

## ops/ Layout

```
ops/
├── fly.toml               # production app config
├── fly.staging.toml       # staging app config
├── Dockerfile             # multi-stage build; runtime image is small
├── docker-compose.yml     # local dev (Postgres + reeve + signet stub)
├── scripts/
│   ├── provision-tenant.sh    # creates tenant + Plivo subaccount + R2 prefix
│   ├── deploy.sh
│   ├── migrate.sh             # runs Postgres migrations
│   └── rotate-secret.sh
└── runbooks/              # mirrors operations-runbook-skeleton.md, but executable
    ├── incident-customer-impacting.md
    ├── incident-not-customer-impacting.md
    └── tenant-export.md
```

## marketing/ Layout

```
marketing/
├── index.html             # one-page reeve.tools site, plain HTML + Tailwind CDN
├── talk-to-us.html        # the only form: company name, contact, what they do
└── assets/
    ├── styles.css
    └── reeve.svg
```

Deployed to Cloudflare Pages from the `marketing/` directory. No build step. The marketing site has no JavaScript beyond a form-submit handler.

## CLAUDE.md (Project-Specific)

A `CLAUDE.md` at the repo root documents:

- The dependency rules listed above (so Claude doesn't violate them when adding code).
- The "no vendor SDKs in domain/" rule.
- The "real Postgres in integration tests, no mocks" rule.
- The "server-rendered HTML, no SPA, no client-side state" rule.
- Pointers to architecture.md, build-plan.md, and the open-question registry.
- Reminders about the apprentice/Signet HTTP-only consumption pattern.

This file is the first thing Claude reads when working in the repo. Per the global CLAUDE.md directive on REVIEW.md setup, a `REVIEW.md` will also be added with the project-specific automated-review prompts.
