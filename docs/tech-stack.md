# Reeve Tech Stack

Concrete choices with rationale. Each decision is recommended for v0 unless otherwise noted. Cross-references: [architecture.md](architecture.md), [repo-structure.md](repo-structure.md), [build-plan.md](build-plan.md), [cost-projection.md](cost-projection.md).

## Language and Runtime

**TypeScript on Node.js (LTS)**.

Reasons:
- Every external integration reeve depends on (Stripe, Plivo, Google APIs, Anthropic) ships a first-class TypeScript SDK. No second-class community client to maintain.
- The AI-friendly UI decision (server-rendered JSX + HTMX) is a TS sweet spot. JSX-as-template avoids a separate templating language.
- Solo-developer cognitive load matters. One language across backend, agent prompts, JSX templates, tests, and ops scripts.
- Strict-mode TypeScript catches the bulk of bugs the agent + hypervisor architecture is most vulnerable to (wrong state slice, wrong action type, off-by-one in confidence comparison).

**Why not Bun for v0**: Bun is genuinely good and probably right for v1. For v0 with a solo founder and a "must work" mandate, Node's deployment maturity (Fly.io has first-class Node support, every monitoring tool understands Node, every npm package has been tested on Node) outweighs the DX wins. Migrate to Bun in v0.5+ if it removes pain.

**Why not Python**: apprentice and Signet are Python and Rust respectively, but they are consumed over HTTP. Reeve's domain (lots of small, fast HTTP endpoints + JSX rendering + concurrent webhook handling) is JS-territory. Python's threading model and frontend story would slow us down here.

**Why not Go or Rust**: solo dev. Both are excellent for the parts of the system that need them; neither has the integration SDK ecosystem TS does. Use Rust where Signet uses Rust (its own crate) and TS for reeve.

## HTTP Framework

**Hono**.

Reasons:
- Native JSX support, server-side. Routes return JSX components rendered to HTML strings. No template language, no JSX-only bundler.
- Tiny, fast, modern API. Runs on Node, Bun, Deno, Cloudflare Workers — future-proof if reeve ever needs to move.
- Content negotiation is first-class — the same route can serve `text/html` and `application/json` from one handler.
- Middleware ergonomics handle auth, tenant context injection, request correlation cleanly.

**Alternative considered**: Fastify (excellent, but no native JSX; would require ejs/eta/handlebars layered on top). Express (too unstructured for a project of this scope).

## Frontend

**Server-rendered Hono JSX + HTMX + Tailwind CSS**.

Reasons (cascaded from architecture.md's UI Implementation section):
- Operator's assistant + future agents read reeve via the same routes the browser uses. Content negotiation: browser gets HTML, agent gets JSON.
- HTMX handles surgical partial updates (review queue refresh, chat thread append) without any framework overhead. ~14kb of JS, served from `public/htmx.min.js`.
- Tailwind via CDN for v0 (one `<link>` tag in the layout). Switch to a static Tailwind build in v0.1 for performance, but only if it matters.
- Zero bundler. Zero state management. Zero hydration.

**Explicitly rejected**: React, Vue, Svelte, Angular, Next.js, Remix, Vite, Webpack, esbuild-as-bundler. These optimize for the wrong things in this product.

## Database

**PostgreSQL 16+** (latest stable).

Components:
- `pgvector` extension for embeddings. Distance functions: cosine for semantic recall.
- `pg_trgm` extension for fuzzy text search (customer dedup, name matching).
- `btree_gist` extension for the booking exclusion constraint.
- Apache AGE deferred until graph queries become a hot path (v0.5+).

**Hosting**: Neon free tier for v0 (3GB storage, branchable databases for staging vs. production). Migrate to a paid plan when storage or compute justifies it.

## Postgres Client

**`pg` (node-postgres) + a thin query helper**.

No ORM. No query builder DSL.

Reasons:
- Raw SQL is the most AI-readable representation of database access. Future Claude sessions, the agent itself (when it writes queries), and human reviewers all read SQL fluently. ORM DSLs require translation.
- Tenant isolation via `app.current_tenant_id` session variable + RLS is easier to reason about with explicit SQL than with an ORM that abstracts session state.
- Migrations stay close to the code. Schema changes don't require regenerating an ORM client.

**Query helper**: a tiny wrapper that takes a tagged template, parses parameters safely, and runs against the pool with the tenant context set. ~50 lines of code, no dependency.

**Alternative considered**: Drizzle (fine; mature; but adds a typed-DSL layer that obscures SQL during AI-assisted debugging). Knex (older, query-builder; same drawback).

## Migrations

**`dbmate`**.

Reasons:
- Plain SQL files. Numbered + timestamped. Forward-only (`up`-only).
- Single static binary, no Node toolchain dependency. Works in the CI image.
- Works with any Postgres connection string including Neon.
- AI-readable — Claude can read and write migrations without learning a JS DSL.

**Alternative considered**: `node-pg-migrate` (works, but the JS-DSL form mixes SQL with code). Prisma migrate (heavy, generates an ORM client we don't want).

## Job Queue

**`pg-boss`**.

Reasons:
- Postgres-native. Same database as the rest of the system. No Redis. No separate Ops surface for the queue.
- Transactional job creation: enqueue + state mutation in one transaction.
- Scheduled jobs (cron-like) for reminders, morning summaries, retries.
- Free, mature, simple Node API.

**Alternative considered**: BullMQ (excellent but requires Redis, which we want to avoid in v0). Inngest, Trigger.dev (managed, expensive, lock-in). Hand-rolled cron + Postgres polling (the path to a maintenance nightmare).

## Authentication and Sessions

**Magic-link auth + Postgres-backed sessions**.

Reasons:
- No passwords. No password reset flows. No credential stuffing. The operator gets an email with a link, clicks it, becomes logged in.
- Email delivery via Resend (free tier covers v0 volume; paid is cheap; reliable deliverability without configuring SES).
- Sessions stored in Postgres, signed cookie carries the session ID. Standard, boring.

**Auth library**: roll our own. Magic-link auth is ~150 lines of code with no library required. Lucia-auth was attractive but has been deprecated; the alternatives add more weight than the auth flow itself.

**Operator OAuth (Google, QuickBooks)** is a separate concern from operator login. OAuth tokens are credentials stored in the Signet vault for use by integration adapters, not for authenticating the operator into reeve.

## Authorization

Two layers:

- **Signet**: capability tokens for agent actions. Every state-mutating call by the agent goes through the Signet preflight rule set. v0 uses the Signet stub; v0.1 swaps in real Signet.
- **Application-level RBAC**: minimal in v0. Two roles only — operator (full tenant access) and reeve-internal (system processes). Multi-operator, staff, and read-only roles are v2.

The agent never has more capability than the operator does. Capabilities are scoped per action class (a "scheduling" capability does not let the agent issue refunds).

### Signet Stub Threat Model (v0)

The v0 Signet stub stores tenant credentials in a Postgres `signet_vault` table, encrypted at the column level with a key derived from a Fly.io secret. The threat model is acceptable for the design-partner phase but not beyond:

- **In scope**: limited blast radius from a stolen Postgres dump (without the Fly.io secret, the encrypted credentials are useless). Limited blast radius from a stolen application binary (without the Postgres data, no useful keys). Tenant isolation through RLS.
- **Out of scope**: an attacker who compromises the founder's machine and exfiltrates both the Fly.io secret and the Postgres backup will decrypt every tenant's credentials. This is the same threat profile as a small startup with `.env` file secrets, which is the industry baseline for early-stage products.
- **Why this is acceptable for v0**: the design partner phase has one tenant, the founder is the only human with admin access, and the surface area is contained.
- **Why this must change for v1**: at scale the consequences of a credential breach are unbounded. The swap to real Signet (out-of-process, separately attested, key escrow architecture) is the v0.1 ship gate. Treat it as urgent — every additional tenant onboarded onto the stub increases the cost of the eventual breach.

## Observability of the Persistence Layer

Per-projection-query latency is a metric to add in v0.1. The graph projection in `src/persistence/projections/` is on the hot path for every agent decision (context-bundle building); slow projections cascade into agent latency. Track P50/P95/P99 per projection function and alert on regression.

## Anthropic SDK

**`@anthropic-ai/sdk`**.

Conventions (per the claude-api skill):
- Prompt caching enabled on every long-lived prompt context (role prompts, tenant policy, recent conversation history). Cache TTL set to 5 minutes baseline, longer for stable-by-day contexts.
- Model selection: claude-sonnet-4-6 for the agent loops in v0 (cost balance), claude-opus-4-7 for the operator-facing agent (where reasoning quality matters most). Re-evaluate quarterly.
- Tool use for state mutations — never let the model emit free-form actions; every action goes through a typed tool.
- Streaming responses for the operator chat interface; non-streaming for agent loops where the action is what matters.

## Channel Adapters

| Channel | Library | Notes |
|---|---|---|
| Telephony (primary) | `plivo` (npm) | Voice + SMS. Per-tenant subaccount provisioning. |
| Telephony (fallback) | `twilio` (npm) | Contract-test compatibility only in v0. |
| Email | `googleapis` (npm) | Gmail via Workspace OAuth. Pub/Sub push notifications for inbound. |
| Calendar | `googleapis` (npm) | Google Calendar. Watch channels for inbound events. |
| Payments | `stripe` (npm) | Stripe Connect Express. Webhooks signed and verified. |
| Imports: QBO | `node-quickbooks` (npm) | Community SDK. Intuit's official SDK is Java only. |
| Imports: Stripe | `stripe` (npm) | Same SDK as payments, list endpoints. |
| Imports: CSV | `papaparse` (npm) | Streaming CSV parsing for large uploads. |

## Object Storage

**Cloudflare R2**.

Reasons:
- Free tier covers all v0 volume (10GB storage, 1M Class A operations / month).
- S3-compatible API, so the AWS SDK works (`@aws-sdk/client-s3`).
- No egress fees (vs. S3) — important when serving call recordings back to operators.

Stored: call recordings, email attachments, operator-uploaded documents, exported reports, apprentice model checkpoints (v0.5+).

## Observability

**v0 stack** (under-$200/month total constraint):

- Logs: structured JSON to stdout. Fly.io ingests automatically and exposes via `fly logs`. Free.
- Metrics: Fly.io built-in (CPU, memory, request rate, error rate per route). Free.
- Uptime monitoring: BetterStack free tier (10 monitors). Paged via email + SMS.
- Error tracking: Sentry free tier (5k errors / month) added in Sprint 5 when the agent loop goes live.

**v0.1+ stack additions**:

- Logs: Axiom.co free tier (500GB / month) for searchable structured logs. Send via Fly.io log shipper.
- Tracing: OpenTelemetry SDK + Honeycomb free tier when request shapes get complex enough that span-by-span debugging matters.
- Per-tenant metrics: custom metrics emitted alongside the application logs and aggregated in Axiom queries until volume forces a real metrics store.

The v1 expansion of observability is in [operations-runbook-skeleton.md](operations-runbook-skeleton.md).

## Logging

**Structured JSON logs to stdout**, parsed automatically by Fly.io and any modern log store.

Logger: `pino` (npm). Reasons: fast, structured-by-default, ships JSON, integrates with `pino-http` for request-correlated logs.

Required fields on every log line:
- `level`, `time`, `msg` (pino defaults)
- `tenant_id` (whenever in a tenant-scoped context)
- `correlation_id` (per-request, propagated through job handlers)
- `actor` (operator id, agent role, or system)

PII rules:
- Phone numbers and email addresses are logged in masked form (`+1***1234`, `b***@example.com`) unless explicitly debugging a customer-record dedup issue.
- Customer names are not logged at info level. Logged at debug level only when explicitly enabled per-tenant for support.
- No payment details ever in logs. Stripe handles those; we log Stripe charge IDs only.

## Testing

**Vitest**.

Reasons: fast, modern, native TypeScript, parallel by default, supports both unit and integration tests in one runner, good IDE integration.

Test database: Postgres in Docker locally and as a service container in GitHub Actions CI. No mocked databases for integration tests (per the architectural constraint).

Property-based testing: `fast-check` for tenant-isolation invariants ("no permutation of operations across two tenants ever leaks data") and concurrency invariants ("no permutation of concurrent booking inserts ever produces a double-booking").

HTTP testing: Hono ships with a `testClient` helper; use it directly without supertest.

Details in [test-strategy.md](test-strategy.md).

## Linting and Formatting

**Biome**.

Reasons:
- Single tool replaces ESLint + Prettier with a faster, less-configured implementation.
- Solo-developer setup time matters; Biome works out of the box.
- Includes import sorting and import organization.

**Configuration**: strict TypeScript, no implicit any, no console.log (use the logger), no unused imports, import order enforced.

## Dev Tooling

- **Make** as the dev interface. `make dev`, `make test`, `make migrate`, `make deploy-staging`. Matches the pattern in apprentice and Signet.
- **Docker Compose** for local Postgres + Signet stub during dev.
- **GitHub Actions** for CI. Free tier (2000 minutes / month) covers v0.
- **`direnv`** with a `.envrc` that sources `~/.profile` for API keys (per global CLAUDE.md).

## Deployment

- **Fly.io** for app + worker. Single machine in `iad` (or the design partner's nearest region) for v0. Vertical-scale before horizontal-scale; reach for a second machine only when measured load forces it.
- **Neon** for Postgres. Free tier in v0; smallest paid plan when volume justifies.
- **Cloudflare R2** for blobs.
- **Cloudflare Pages** for the marketing site (`reeve.tools`). Static. No build step.
- **Cloudflare DNS** for both the marketing apex and the app (`app.reeve.tools`).

## Decision Summary Table

| Layer | Choice | Rationale Anchor |
|---|---|---|
| Language | TypeScript / Node LTS | Solo dev + integration ecosystem |
| HTTP framework | Hono | JSX SSR + content negotiation + tiny |
| Frontend | Hono JSX + HTMX + Tailwind CDN | AI-friendly + zero bundler |
| Database | PostgreSQL 16 + pgvector + pg_trgm + btree_gist | One store, four roles |
| DB client | `pg` + thin helper | Raw SQL > ORM DSL for AI-readability |
| Migrations | dbmate | Plain SQL files, single binary |
| Job queue | pg-boss | Postgres-native, no Redis |
| Auth | Magic-link + Postgres sessions | No passwords, simple |
| Authz | Signet (agent) + 2-role RBAC (operator) | Capability-based + minimal |
| LLM | `@anthropic-ai/sdk` w/ caching | Prompt caching always-on |
| Telephony | Plivo (primary), Twilio (fallback) | Per-tenant subaccount, fallback compatibility |
| Email | googleapis + Pub/Sub | Workspace OAuth, push inbound |
| Calendar | googleapis + watch | Two-way sync |
| Payments | Stripe Connect | Operator owns account, MoR cascade |
| Imports | node-quickbooks, stripe, papaparse | Best-of-breed per source |
| Object storage | Cloudflare R2 | Free tier, no egress fees |
| Logger | pino | Fast, structured JSON, masking conventions |
| Tests | Vitest + real Postgres | No mocked DB in integration |
| Lint/format | Biome | One tool, fast |
| Dev | Make + Docker Compose | Matches apprentice/Signet pattern |
| Hosting | Fly.io + Neon + R2 + Cloudflare Pages | Under-$200/month v0 target |

## What Is Explicitly Not in v0

- Redis, RabbitMQ, NATS, Kafka, or any other message broker beyond pg-boss.
- React / Vue / Svelte / Angular / Next.js / Remix.
- Prisma / Drizzle / Knex / TypeORM / Sequelize.
- Datadog / NewRelic / Splunk / any paid APM.
- Kubernetes / ECS / Cloud Run / Lambda.
- gRPC, GraphQL.
- Service mesh, sidecar proxies, ingress controllers.
- Terraform, Pulumi, Ansible. Fly.io's TOML and the Cloudflare dashboard are the deployment surface.

The bar for adding any item from this list later is: a measured, named problem that the simpler stack cannot solve. Not "best practices."
