# Reeve Operations Runbook Skeleton

Pre-launch checklist, monitoring, on-call, incident response, and the recurring procedures that keep the product running. This is a skeleton — sections expand into executable runbooks under `ops/runbooks/` as the product matures. Cross-references: [architecture.md](architecture.md), [risk-register.md](risk-register.md), [build-plan.md](build-plan.md).

## Pre-Launch Checklist (Sprint 8 of v0)

Block production go-live until every item below is checked or has a documented N/A with a justification.

### Infrastructure
- [ ] Production Fly.io app deployed; staging app exists for pre-deploy soak.
- [ ] Production Postgres on Neon, paid plan if needed; daily automated backups confirmed working (test a restore once before launch).
- [ ] Cloudflare R2 bucket configured; per-tenant prefix scheme verified.
- [ ] Cloudflare DNS for `app.reeve.tools` and apex `reeve.tools` working.
- [ ] TLS certificates issued and auto-renewing.

### Observability
- [ ] Stdout JSON logs flowing to Fly.io log retention (default 7 days minimum).
- [ ] BetterStack monitor pinging the health endpoint on a 1-minute schedule. Alert on 2 consecutive failures.
- [ ] Sentry capturing unhandled errors. Alert on new issue types or sustained spikes.
- [ ] Per-tenant API spend metric emitted to logs and queryable.

### Security
- [ ] Magic-link expiry verified (15 min, single use).
- [ ] All webhook handlers verify signatures (Telnyx Ed25519, Stripe HMAC, Google OAuth bearer).
- [ ] Database row-level security policies active and tested.
- [ ] No secrets committed to the repo (`gitleaks` or equivalent run in CI).
- [ ] Production environment variables stored in Fly.io secrets, not in env files. Run `make check-prod-env` against the live secrets before deploy.
- [ ] Backup encryption verified (Neon backups are encrypted by default; verify the key chain).

### Tenant Data
- [ ] DPA template ready and signed by the design partner before live data flows.
- [ ] Audit log retention policy documented (12 months default; longer for HIPAA-mode tenants).
- [ ] GDPR/CCPA request handler documented (manual for v0; automated by v0.5).
- [ ] Per-tenant data export tooling tested.

### Vendor Accounts
- [ ] Telnyx production account; Messaging Profile + Voice API config wired to per-tenant `/webhooks/telnyx/<tenantId>/{sms,voice}`. Ed25519 public key downloaded into `TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM`.
- [ ] Twilio fallback adapter is stubbed pending reeve.tools post-POC signup (per project memory). Real fallback wiring lands when the reeve.tools email can register.
- [ ] Anthropic API key set and Tier 2 access requested.
- [ ] Stripe Connect platform account in live mode; webhook endpoint registered at `/webhooks/stripe`.
- [ ] Google Cloud project for Workspace integration; OAuth consent screen verified for production.

### Communication
- [ ] Status page exists (BetterStack or simple static page on Cloudflare Pages).
- [ ] Operator notification channels configured (operator's preferred — email + their personal SMS).
- [ ] Founder paging channel configured (PagerDuty or push notifications via Pushover/equivalent).

### Documentation
- [ ] CLAUDE.md, REVIEW.md in the repo.
- [ ] This runbook updated with concrete procedures (not just headers).
- [ ] DPA, ToS, Privacy Policy reviewed by legal for the SMB context (template adequate; full counsel review deferred to v1).

## Monitoring and Alerting Thresholds

(Initial defaults; tune against observed baselines after 30 days.)

| Signal | Threshold | Action | Severity |
|---|---|---|---|
| Health endpoint unreachable | 2 consecutive 1-min failures | Page founder | P1 |
| Inbound webhook 5xx rate | >5% over 5 min | Page founder | P1 |
| Outbound message failure rate | >5% over 5 min | Page founder | P1 |
| Postgres connection errors | any | Page founder | P1 |
| Neon disk usage | >80% | Email founder | P3 |
| Anthropic API error rate | >10% over 5 min | Email founder | P2 |
| Per-tenant API spend | >150% of daily average | Email founder | P3 |
| Per-tenant SMS spend | >300% of daily average (spam) | Email founder + suppress auto-reply | P2 |
| Review queue depth (any tenant) | >50 items pending | Email operator + founder | P3 |
| Phase-class correlation drop (v0.5+) | Below threshold for rolling 7 days | Auto-fallback to Phase 2 + email operator | P3 |
| Job-queue depth | >100 jobs pending >5 min | Email founder | P2 |
| Tenant onboarding stuck | >24 hours since last progress event | Email founder | P3 |

Severity definitions:

- **P1**: customer-impacting; phone system or messaging is degraded. Founder responds within minutes.
- **P2**: degraded but not customer-facing; founder responds within hours during business time.
- **P3**: trends to monitor; founder reviews next morning summary.

## On-Call Options

The product runs the operator's phone system. Downtime is catastrophic. The retirement-money pricing model under-prices on-call (per [risk-register.md](risk-register.md) R-21).

Three options, with tradeoffs:

### Option 1: Founder Solo (v0 only — not sustainable beyond design-partner phase)

- Founder is the only on-call. Single pager. 24/7 coverage from one human.
- **Acceptable for**: v0 with one design partner, where outage scope is limited and founder is full-time on the project.
- **Not acceptable for**: any state with two or more paying tenants, or any state where the founder is splitting attention with another company.
- **Maximum tenable duration**: 60-90 days from production launch. After that, must transition.

### Option 2: Co-Founder or Trusted Engineer Rotation

- Add a second human (co-founder, contracted senior engineer, or engineer-as-friend) to a 1-week-on / 1-week-off rotation.
- Cost: equity for a co-founder, ~$2-4k/month for a contracted engineer covering ~half the rotation, free for an engineer-as-friend trade.
- **Required for v1**.
- **Trigger to set up**: 60 days before the second design partner goes live, regardless of v0.5 / v1 progress.

### Option 3: Managed Operations Contract

- Contract with a managed-services partner that provides on-call support against a documented SLA. Examples: smaller MSP shops, Fly.io's enterprise support tier (when reeve scales to it), or specialized startup-ops providers.
- Cost: $1-3k/month at v0.1 scale for tier-1 support, much higher for tier-2 and code-aware response.
- Requires runbook quality high enough that a non-author can resolve P2 incidents without paging the founder.
- **Recommended path**: combine Option 2 (founder + one human for code-aware response) with Option 3 (MSP for tier-1 monitoring + comms during business hours).

The plan is: solo through v0; Option 2 active by v0.1 launch; Option 3 layered in for v1 to reach 24/7 coverage without founder pager fatigue.

## Incident Response Template

When an alert fires:

1. **Acknowledge** the page within the SLA (P1: 5 min, P2: 1 hour, P3: next business day).
2. **Open an incident channel** — Slack or messaging channel dedicated to this incident; if solo, a dated note in `ops/incidents/YYYY-MM-DD-short-description.md`.
3. **Triage**: read the alert details, check the dashboards, check recent deploys, check the vendor status pages (Telnyx, Stripe, Google, Anthropic, Fly.io, Neon, Cloudflare).
4. **Decide the response posture**:
   - Code bug → revert to last known-good deploy. Investigate after.
   - Vendor outage → switch to fallback if available, document, communicate.
   - Data integrity issue → STOP all writes; investigate before any further action.
   - Unknown → start with reverting recent deploys; if not it, escalate to read-only mode and investigate.
5. **Communicate** affected operators using the customer-impacting comms template if customer-facing.
6. **Mitigate** and verify mitigation actually fixed the symptom.
7. **Post-incident**: file a post-mortem in `ops/incidents/`. Mandatory; not optional.

## Customer-Impacting Incident Communication Template

For incidents where the operator's customers might experience degraded service.

Send via the operator's preferred channel (their personal SMS + email simultaneously is the v0 default).

```
Subject: [reeve] Incident affecting your service — <one-line description>

We are currently investigating an incident affecting <specific area: inbound calls / outbound SMS / calendar sync>.

What this means for you right now:
- <Concrete impact>
- <Workaround if any: "your customers can still reach you on your personal cell at +1XXX-XXX-XXXX">

What we're doing:
- <Current action>
- We will update you in <30 / 60 / 120> minutes.

Status page: status.reeve.tools

— [Founder name]
```

Updates every 30-120 minutes (based on severity) until resolved. Resolution message includes a one-paragraph summary of what happened and what we're doing to prevent recurrence.

## Weekly Tenant Health Review

Every Monday morning, founder spends 30 minutes reviewing each live tenant:

- Review queue depth and time-to-decision trends.
- Per-tenant API spend trend.
- Per-tenant phase state (v0.5+).
- Operator engagement (logins, chat messages to operator-facing agent).
- Any unresolved incidents or open follow-ups from prior weeks.

Output: a 5-line note per tenant, attached to the tenant's record in reeve. Surfaced in the weekly retro for the founder's own planning.

## Audit Log Retention

- **Default retention**: 12 months for the events table; older events archived to R2 in compressed form, retrievable on request.
- **HIPAA-mode tenants**: 6 years per HIPAA's standard retention rule.
- **Legal hold**: any tenant under active litigation has retention extended indefinitely until the hold lifts.
- **Deletion requests** (GDPR/CCPA): processed by overwriting customer-PII fields in the events table while preserving structural metadata (timestamps, action types). The event itself remains for audit; the PII is gone.

The retention policy is implemented as a scheduled job that runs nightly: identify events older than the retention window, archive to R2, then delete from the events table. Archive entries are encrypted with a per-tenant key.

## GDPR / CCPA Deletion Process

The operator is the data controller for their customers' PII; reeve is the processor under a DPA.

When an operator forwards a customer deletion request:

1. **Verify** the operator's authority to make the request (check via the standard auth path).
2. **Identify** all records belonging to the named customer across customers, conversations, messages, bookings, invoices, payments, events. Use the customer record as the spine.
3. **Confirm** with the operator before destructive action: show what will be deleted vs. what will be retained as masked-event-history (audit trail).
4. **Delete** PII fields. Retain structural records with PII redacted.
5. **Confirm** to the operator with a deletion certificate including a list of redacted record IDs and timestamps.

For v0, this is manual (founder runs a documented script). v0.5 automates the operator-side flow: the operator can issue a deletion command in their chat interface, sees the preview, confirms, and the system executes.

Stripe-held payment data is governed by Stripe's own retention; reeve does not delete payment-method details (we never store them — we store Stripe customer IDs and payment intent IDs only).

## Backup and Disaster Recovery

- **Postgres backups**: Neon's automated backups (point-in-time-recovery up to 24 hours on the Launch plan; 7 days on higher plans). Verified by performing a test restore once before launch and quarterly thereafter.
- **R2 backups**: not strictly required (R2's own durability is high); call recordings replicated to a secondary R2 bucket weekly via a scheduled job.
- **Application code**: GitHub is the source of truth; no separate backup needed beyond GitHub's own resilience.
- **Secrets**: stored in Fly.io secrets and a private 1Password vault; the vault is the disaster-recovery copy.

DR plan:
- **Loss of Fly.io app**: redeploy from the last green main commit; data is in Neon and unaffected.
- **Loss of a Neon database**: restore from PITR; if PITR window has lapsed, restore from the latest daily backup (data loss possible up to 24h).
- **Loss of Cloudflare account**: rare but devastating; secondary cloud DNS provider (e.g., DNSimple) holds a passive zone copy.

## Secrets Rotation

| Secret | Rotation cadence | Procedure |
|---|---|---|
| Telnyx API key | Annually or on suspected compromise | Rotate in Telnyx dashboard → Auth → API Keys; `fly secrets set TELNYX_REEVE_API_KEY=... -a reeve`; deploy |
| Telnyx Ed25519 signing key | When Telnyx rolls the platform key (rare, announced) | Re-download PEM from Messaging Profile; `fly secrets set TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM="$(cat key.pem)" -a reeve`; deploy |
| Stripe Connect platform key | Annually | Rotate in Stripe dashboard → Developers → API Keys; `fly secrets set STRIPE_REEVE_RESTRICTED_KEY=...`; deploy |
| Stripe webhook signing secret | When endpoint changes or compromise | Re-roll in Stripe → Webhooks; `fly secrets set STRIPE_REEVE_WEBHOOK_SECRET=...`; deploy |
| Google OAuth client secret | Annually | Rotate in Google Cloud Console → Credentials; `fly secrets set GCP_REEVE_OAUTH_CLIENT_SECRET=...`; deploy |
| Anthropic API key | Quarterly | Rotate in Anthropic console; `fly secrets set ANTHROPIC_API_KEY=...`; deploy |
| Postgres connection string | When Neon roles change or compromise | Update role password in Neon → Roles; `fly secrets set DATABASE_URL=... AUTH_DATABASE_URL=...`; deploy |
| Resend API key | Annually | Rotate in Resend dashboard; `fly secrets set RESEND_REEVE_API_KEY=...`; deploy |
| Per-tenant Telnyx credentials | When tenant churns or compromise | Delete from signet vault via tenant cleanup script; revoke at Telnyx if a sub-account |
| SIGNET_STUB_ENCRYPTION_KEY | Annually or on compromise | Generate fresh 48+ char value; **must run a re-encryption migration first** to rewrite `signet_vault_stub` rows under the new key (procedure documented separately when v0.1 swaps to real Signet); `fly secrets set` last |
| ADMIN_INJECT_TOKEN | After every pager rehearsal | `fly secrets unset ADMIN_INJECT_TOKEN -a reeve`; routes vanish on next deploy |

Rotation is logged as an event for audit. A documented "rotation completed" checklist confirms everything that depended on the old secret is using the new one.

## Telephony Number Portability

When a tenant churns from reeve and wants to keep their reeve-provisioned number:

1. **Verify** the operator's identity and right to the number (their reeve account).
2. **Initiate** Telnyx's number-portability process via the dashboard (Numbers → Port-Out). LOA — letter of authorization — signed by the operator and uploaded.
3. **Coordinate** with the operator's destination provider for the actual port-out window (typically 5-10 business days).
4. **Continue** to receive inbound calls during the port-out window; route the operator's old reeve flows to whatever forwarding the operator wants.
5. **Confirm** completion with both operator and Telnyx. Mark the number released in reeve's tenant record (clear the row from `signet_vault_stub` for `(tenant_id, vendor=telnyx, credential_key=phone_number)`).

If the operator wants to keep using *their existing* number (which they had before reeve), this is a port-in instead. Same shape, opposite direction; documented separately when first encountered (likely v0.1 or later).

## Pre-Launch Pager Rehearsal

Before the design partner goes live, deliberately trip each P1 alert to confirm the pager fires. Run against staging (`https://staging.reeve.tools`); never inject against production unless coordinated with the operator.

Set `ADMIN_INJECT_TOKEN` on the staging Fly app first (`fly secrets set ADMIN_INJECT_TOKEN=$(openssl rand -hex 32) -a reeve-staging`). Read the value back with `fly secrets list -a reeve-staging` for the curl below. **Unset the token after rehearsal** (`fly secrets unset ADMIN_INJECT_TOKEN -a reeve-staging`).

### P1: Health endpoint unreachable

```sh
TOKEN="<admin-inject-token>"
curl -X POST https://staging.reeve.tools/admin/inject/health.db_unreachable \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"duration_seconds": 180}'
```

Wait 2 minutes. BetterStack should fire the P1 alert; the configured paging channel (PagerDuty/Pushover/SMS) should ring. Inject auto-clears at 180s. Force clear early:

```sh
curl -X DELETE https://staging.reeve.tools/admin/inject/health.db_unreachable \
  -H "Authorization: Bearer $TOKEN"
```

### P1: Postgres connection errors

Synthetic inject is intentionally not provided — flipping `AUTH_DATABASE_URL` on staging Fly and restarting the machine is the realistic test:

```sh
fly secrets set AUTH_DATABASE_URL=postgres://wrong:wrong@localhost/wrong -a reeve-staging
fly machines restart --select -a reeve-staging
# wait 2 min for the alert to fire, then restore:
fly secrets set AUTH_DATABASE_URL=<real-value> -a reeve-staging
fly machines restart --select -a reeve-staging
```

### P1: Webhook 5xx rate

Send Telnyx-shaped requests with deliberately invalid signatures so the webhook rejects them:

```sh
for i in $(seq 1 30); do
  curl -X POST https://staging.reeve.tools/webhooks/telnyx/00000000-0000-0000-0000-000000000000/sms \
    -H 'telnyx-signature-ed25519: invalid' \
    -H 'telnyx-timestamp: 1' \
    -d 'not a real payload'
done
```

The webhook should return 401s (invalid signature). The 5xx-rate alert won't fire — but the rejected-webhook count will spike, which is a separate dashboard signal. To exercise true 5xx, drop the staging DB briefly so a downstream `insertInboundSms` fails inside an otherwise-valid signed event. Reserved for the operator's discretion since it requires a real signed body.

### Verification checklist

- [x] BetterStack received the injected readiness failure event for
      `health.db_unreachable` (incident `977854500`, 2026-06-14T02:35:00Z).
- [x] Configured paging channel sent an email within the SLA (P1: 5 min):
      timeline item `4220113050` sent email to `admin@reeve.tools` at
      2026-06-14T02:35:01Z.
- [x] Sentry captured no false-positive errors: zero staging issues returned
      from Sentry project `reeve-1i/node` for the last 24h.
- [x] After clearing inject, BetterStack reported recovered at
      2026-06-14T02:40:01Z.
- [x] `ADMIN_INJECT_TOKEN` removed from staging secrets.

## Platform Subscription Billing (Direct Stripe webhook)

Reeve bills tenants for the Reeve SaaS subscription through ONE platform Stripe account (distinct from the per-tenant Stripe Connect Express rails, where each tenant is its own merchant of record). Stripe posts billing webhooks directly to Reeve's public Hono route at `/webhooks/stripe-billing`.

Pieces:

- **Adapter**: `src/adapters/payments/stripe-billing.ts` — creates a platform customer + subscription with deterministic F-007 idempotency keys; verifies webhook signatures (`constructEvent`). Uses `STRIPE_REEVE_SECRET_KEY` + `STRIPE_PLATFORM_WEBHOOK_SECRET`.
- **Direct ingress**: `src/web/webhooks/stripe-billing.ts` reads the raw request body, verifies `stripe-signature`, then passes the verified event to `src/jobs/process-stripe-billing-webhook.ts`.
- **Mapping** → `billing_state`: `active`→`active`, `trialing`→`trialing`, `past_due`/`unpaid`/`paused`→`past_due`, `canceled`/`incomplete_expired`→`canceled`, `incomplete`→`none`. Unknown status → no transition (fail-closed). Driven by the PLATFORM actor `{ kind: 'platform_admin', id: 'system:stripe-webhook' }`; the verified Stripe signature is the authority — never a client/self-serve value.
- **Idempotency**: deduped on the Stripe event id in `stripe_webhook_events` (`ON CONFLICT DO NOTHING`); a re-delivered event drives at most one transition.

Required config (Fly secrets): `STRIPE_REEVE_SECRET_KEY`, `STRIPE_PLATFORM_WEBHOOK_SECRET`, plus `STRIPE_PLATFORM_PRICE_ID` for the onboarding subscription step. Unset → the direct webhook route fails closed and the onboarding billing step stays a safe stub (no charge).

**DEFERRED — founder final step: LIVE Stripe-sandbox validation.** The slice is built + tested at Stripe TEST-MODE / adapter-contract level (no live keys required to run the suite). Before launch the founder must, against a real Stripe sandbox: (1) register the direct Reeve webhook URL and point Stripe billing webhooks at `/webhooks/stripe-billing`; (2) configure the platform price + `STRIPE_PLATFORM_WEBHOOK_SECRET`; (3) run a test-mode subscription end-to-end and confirm `subscription.created/updated/deleted` events reach Reeve and flip `billing_state` for the tenant; (4) confirm a re-delivered event is a no-op (idempotency) and a bad-signature event is rejected (fail-closed). Also still deferred: the `billing_state` column default hardening (currently `'active'` for legacy-row compatibility — new tenants should not inherit entitlement implicitly; see the billing-state stub-hardening task).

## Procedures Deferred to Code-and-Document

These are listed here so they're not forgotten; they expand into proper executable runbooks under `ops/runbooks/` as v0 progresses:

- **Tenant onboarding**: detailed in [onboarding-flow.md](onboarding-flow.md).
- **Tenant churn / data export**: a tenant can request all their data; runbook spells out the export format and what's included vs. excluded.
- **Apprentice training rollback**: when a per-tenant apprentice update causes correlation regression, runbook for rolling back to the previous checkpoint (v0.5+).
- **Webhook secret rotation when a vendor compromises a key**: emergency runbook; manual today.
- **Operator account recovery when magic-link email is compromised**: founder-mediated recovery process. Document explicitly to avoid social engineering.
