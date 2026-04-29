# Sprint 8 Launch Checklist

The split: this file lists every item that requires a human in a vendor console (the founder). The code-side deliverables are tracked in [sprint-deliverables.md](sprint-deliverables.md) Sprint 8 section. Both must be green before the design partner goes live.

Work this list roughly top-to-bottom; long-lead items (Stripe Connect, Google OAuth verification) start the day Sprint 8 opens, not the week before launch.

## Already done (provisioned 2026-04-29)

- Fly app `reeve` exists under `personal` org (j.andrew.mcentire@gmail.com).
- Fly app `reeve-staging` exists under `personal` org.
- Fly TLS certs requested: `app.reeve.tools` (cert id `eml9yl1`) and `staging.reeve.tools` (cert id `ono0ro9`). DNS records added; certs validating.
- Neon project `lucky-breeze-92808941` in `aws-us-west-2`; branches `main` (production) + `staging`. All 31 migrations applied to both branches.
- `reeve` (NOBYPASSRLS) and `reeve_auth` (BYPASSRLS) roles created on both branches via `ops/scripts/setup-neon-roles.ts`. Connection URIs staged into Fly secrets `DATABASE_URL` and `AUTH_DATABASE_URL`. RLS verified working: `reeve` without tenant context fails with the expected "tenant context required" error; `reeve_auth` bypasses cleanly.
- R2 buckets `reeve-recordings-prod` and `reeve-recordings-staging` created in the `Admin@reeve.tools` Cloudflare account.
- Ten Fly secrets staged on each app (not yet active — take effect on first deploy):
  `ANTHROPIC_API_KEY`, `AUTH_DATABASE_URL`, `BETTERSTACK_REEVE_API_KEY`, `CF_REEVE_ACCOUNT_ID`, `CF_REEVE_API_TOKEN`, `DATABASE_URL`, `NEON_API_KEY`, `RESEND_REEVE_API_KEY`, `SENTRY_REEVE_DSN`, `SIGNET_STUB_ENCRYPTION_KEY` (different random values per app).
- Sentry project exists; DSN plumbed.

## Outstanding before first staging deploy

1. **R2 access keys** (dashboard, ~2 min): the buckets exist but Cloudflare doesn't expose S3-credential creation via API. Go to **Cloudflare Dashboard → R2 → Manage R2 API Tokens → Create API Token**, scope to one bucket each:
   - `reeve-r2-staging` → bucket `reeve-recordings-staging`, Object Read & Write, no TTL
   - `reeve-r2-prod` → bucket `reeve-recordings-prod`, Object Read & Write, no TTL
   Copy access key ID + secret access key from each. Then either share with me to set Fly secrets, or run yourself:
   ```sh
   fly secrets set --app reeve-staging --stage \
     R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
     R2_BUCKET=reeve-recordings-staging \
     R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   # (your account id is in CF_REEVE_ACCOUNT_ID; same shape for the prod app)
   ```
2. **Fly billing card** — confirm verified (you said done; verify with `fly billing show`).
3. **First staging deploy**: `make deploy-staging`. This is the smoke test for everything above. Watch for clean boot + a 200 from `https://staging.reeve.tools/health/ready`.
4. **Then production**: `make deploy-prod CONFIRM=yes` once staging is healthy.

## DNS records to add (to whichever DNS UI controls reeve.tools)

Note: `reeve.tools` nameservers currently point to Google Cloud DNS (`ns-cloud-a*.googledomains.com`). Squarespace's domain product uses Google's DNS infrastructure under the hood, so the Squarespace UI is most likely the place to manage these. If Squarespace doesn't show the right zone, look for the records in Google Cloud DNS instead.

### Production (`app.reeve.tools`)

| Type  | Host                          | Value                                     |
|-------|-------------------------------|-------------------------------------------|
| CNAME | `app`                         | `eml9yl1.reeve.fly.dev`                   |
| TXT   | `_fly-ownership.app`          | `app-eml9yl1`                             |

### Staging (`staging.reeve.tools`)

| Type  | Host                          | Value                                     |
|-------|-------------------------------|-------------------------------------------|
| CNAME | `staging`                     | `ono0ro9.reeve-staging.fly.dev`           |
| TXT   | `_fly-ownership.staging`      | `app-ono0ro9`                             |

### Marketing (`reeve.tools` apex + `www.reeve.tools`)

Apex domains can't use CNAMEs, so these are A/AAAA records pointing at the `reeve-www` Fly app's allocated IPs.

| Type  | Host  | Value                       |
|-------|-------|-----------------------------|
| A     | `@`   | `66.241.124.229`            |
| AAAA  | `@`   | `2a09:8280:1::10d:b085:0`   |
| A     | `www` | `66.241.124.229`            |
| AAAA  | `www` | `2a09:8280:1::10d:b085:0`   |

(`@` means the apex; some DNS UIs use a blank Host or the literal domain name instead.)

After adding, verify with:
```sh
fly certs check app.reeve.tools --app reeve
fly certs check staging.reeve.tools --app reeve-staging
fly certs check reeve.tools --app reeve-www
fly certs check www.reeve.tools --app reeve-www
```

TLS provisioning takes 1–5 minutes once DNS resolves. The marketing app has no content deployed yet; Fly will serve a default page until the `reeve-tools` repo (`~/Code/reeve-tools`) lands its first deploy.

## Resend domain verification

Resend requires SPF + DKIM + DMARC on `reeve.tools` for outbound email to land. The Resend dashboard shows the exact records to add. Do this during the same DNS session as the Fly records above.

## Phase A — Cheap signups (do anytime)

- [x] **Sentry**: project exists, DSN captured into `SENTRY_REEVE_DSN` Fly secret. Add `export SENTRY_REEVE_DSN=...` to `~/.profile` if you want it locally too.
- [ ] **BetterStack**: account exists (API key in `~/.profile`); create monitor at `https://app.reeve.tools/health/ready` on a 1-minute interval, alert on 2 consecutive failures. P1 severity.
- [x] **Cloudflare**: account exists; tokens captured. **R2 must be enabled in the dashboard** (one-time ToS click) before buckets can be created via API.
- [x] **Resend**: account exists, API key captured. **Verify sending domain `reeve.tools`** in the Resend dashboard — it'll give you SPF + DKIM + DMARC records to add to DNS.

## Phase B — Recurring spend decisions

- [x] **Fly.io**: account exists; apps `reeve` and `reeve-staging` provisioned under `personal` org. **Card verification still needed before any deploy that runs machines** — Fly will block the first deploy until billing is set up.
- [x] **Neon Postgres**: project `lucky-breeze-92808941` created on Free tier. Daily backups are part of the Launch tier ($19/mo). Decide whether to upgrade before live data; if yes, do `fly secrets set DATABASE_URL=...` from the Neon connection string.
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
