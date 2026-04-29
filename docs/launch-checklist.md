# Sprint 8 Launch Checklist

The split: this file lists every item that requires a human in a vendor console (the founder). The code-side deliverables are tracked in [sprint-deliverables.md](sprint-deliverables.md) Sprint 8 section. Both must be green before the design partner goes live.

Work this list roughly top-to-bottom; long-lead items (Stripe Connect, Google OAuth verification) start the day Sprint 8 opens, not the week before launch.

## Phase A — Cheap signups (do anytime)

- [ ] **Sentry**: free tier; create a Node project; copy the DSN. Set `SENTRY_DSN` Fly secret later. (Wired by code in #34.)
- [ ] **BetterStack**: free tier; create monitor at `https://app.reeve.tools/health/ready` on a 1-minute interval, alert on 2 consecutive failures. P1 severity.
- [ ] **Cloudflare**: account for DNS (apex `reeve.tools`, subdomain `app.reeve.tools`) and R2 bucket.
- [ ] **Resend**: account for transactional email (magic links). Free covers 100/day. Set `RESEND_API_KEY` Fly secret. Verify sending domain `reeve.tools`.

## Phase B — Recurring spend decisions

- [ ] **Fly.io**: account + card verified. Plan: 1× shared-cpu-2x in design partner's region (~$15/mo). Pin the region — that's a future migration if it changes.
- [ ] **Neon Postgres**: Launch tier (~$25/mo) once you're certain you're going live; start on Free if you want a dry run. **Daily backups on. Test one restore before any real data lands.**
- [ ] **Anthropic console**: request Tier 2. No cost, just a rate-limit raise. Lead time is hours-to-days.

## Phase C — Long-lead verifications (start day 1 of Sprint 8)

- [ ] **Telnyx**:
  - Create production account (SMS verification of phone, fast).
  - Provision one number (~$5).
  - Create a Messaging Profile pointed at `https://app.reeve.tools/webhooks/telnyx/<tenantId>/sms` (per-tenant URL is templated by `provision-tenant.ts`).
  - Create a Voice API config pointed at `https://app.reeve.tools/webhooks/telnyx/<tenantId>/voice`.
  - Download the Ed25519 public key (PEM format). Set `TELNYX_PUBLIC_SIGNING_KEY_PEM` Fly secret.
  - Generate API key. Set `TELNYX_API_KEY` Fly secret.
- [ ] **Stripe Connect**:
  - Register as a Connect platform (the platform account is yours; per-tenant accounts are operators').
  - Turn on live mode for the platform — this gates on Stripe verifying business info on you.
  - Configure webhook endpoint `https://app.reeve.tools/webhooks/stripe`.
  - Set `STRIPE_REEVE_SECRET_KEY` (live, restricted-key recommended), `STRIPE_REEVE_PUBLISHABLE_KEY`, `STRIPE_REEVE_WEBHOOK_SECRET` Fly secrets.
- [ ] **Google Workspace OAuth**:
  - GCP project for reeve. OAuth consent screen → external/published. Production verification can take **days to weeks** for sensitive scopes — submit immediately.
  - Client ID/secret. Set `GCP_REEVE_OAUTH_CLIENT_ID`, `GCP_REEVE_OAUTH_CLIENT_SECRET` Fly secrets.
- [ ] **Intuit/QBO** (defer if not blocking design partner):
  - Sandbox creds work today (`QBO_ENV=sandbox`).
  - Production app approval has its own gauntlet; can land post-launch if the design partner is fine with sandbox imports for the first 30 days.

## Phase D — Wire-up (depends on Phases A-C)

- [ ] **DNS**: `app.reeve.tools` → Fly app via Cloudflare. Apex `reeve.tools` → marketing site.
- [ ] **TLS**: Fly auto-provisions Let's Encrypt for `app.reeve.tools`. Verify renewal before launch +90 days.
- [ ] **Fly secrets**: deposit every prod env var. Use the env-validator script (delivered by #37) to confirm completeness — it refuses to boot prod with sandbox-shaped settings.
  - `NODE_ENV=production`
  - `DATABASE_URL`, `AUTH_DATABASE_URL`
  - `ANTHROPIC_API_KEY`
  - `RESEND_API_KEY`, `REEVE_BASE_URL=https://app.reeve.tools`, `REEVE_MAGIC_LINK_FROM`
  - `TELNYX_API_KEY`, `TELNYX_PUBLIC_SIGNING_KEY_PEM`
  - `STRIPE_REEVE_SECRET_KEY`, `STRIPE_REEVE_RESTRICTED_KEY` (preferred), `STRIPE_REEVE_PUBLISHABLE_KEY`, `STRIPE_REEVE_WEBHOOK_SECRET`
  - `GCP_REEVE_OAUTH_CLIENT_ID`, `GCP_REEVE_OAUTH_CLIENT_SECRET`
  - `INTUIT_REEVE_CLIENT_ID`, `INTUIT_REEVE_CLIENT_SECRET`, `QBO_ENV=production` (or `sandbox` if deferring)
  - `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_ENDPOINT`
  - `SIGNET_STUB_ENCRYPTION_KEY` (16+ random bytes; rotate after the first 90 days)
  - `SENTRY_DSN`
- [ ] **R2 bucket**: create `reeve-recordings-prod`. Per-tenant prefix is the customer-keyed path; see `src/storage/r2.ts`.
- [ ] **Paging channel**: pick one and confirm it pages your phone reliably.
  - PagerDuty: ~$19/mo, integrates with BetterStack and Sentry directly.
  - Pushover: ~$5 once, simple webhook target.
  - SMS-via-Telnyx-to-yourself: free-ish, but no acknowledgment loop.

## Phase E — Design partner specifics

- [ ] **DPA template**: get the template legal-reviewed. Sign with the design partner before any live data flows. (Reeve is processor; operator is controller. Template should reflect that.)
- [ ] **Telnyx number for design partner**: provision a number under their tenant; if they're porting an existing line, the cutover happens during a planned-downtime window.
- [ ] **provision-tenant.ts**: run against production to create tenant row + Telnyx config + Stripe Connect account link + Workspace OAuth grant. Capture each artifact id in the runbook.

## Phase F — Pre-launch verification (after #34-39 ship)

- [ ] **Env-validator** (#37): runs in CI-shape against staging Fly secrets; refuses to boot if any prod-shaped setting looks sandbox-shaped (test_ Stripe keys, sandbox QBO, localhost URLs, missing required secrets).
- [ ] **Alert-injection harness** (#38): trigger each P1 condition against staging; verify the pager fires for each.
  - `/health/ready` returning 503 (force a DB outage on staging by suspending the Neon DB for 60s).
  - Outbound webhook 5xx rate spike (force-fail a stripe-webhook send).
  - Postgres connection-error storm (briefly toggle Neon credentials).
- [ ] **Backup restore test**: take a Neon backup, restore it to a sibling DB, verify the schema and a sample of rows. One time, before live data.
- [ ] **Design partner sign-off**: written confirmation that reeve is now their primary operational system.

## On-call expectations (restated for clarity)

- Single founder, single pager, 24/7 coverage. The retirement-money pricing under-prices the on-call burden.
- Maximum acceptable duration: 60-90 days from launch. If the design partner is still on-boarded after 90 days and a second tenant is anywhere in flight, transition to a managed paging contract or pause new sales.
- Customer-impacting incidents (P1) require minutes-not-hours response, including overnight. Sundays included unless `no_sundays` policy applies — and it doesn't apply to outages.
