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
- [ ] All webhook handlers verify signatures (Plivo, Stripe, Google).
- [ ] Database row-level security policies active and tested.
- [ ] No secrets committed to the repo (`gitleaks` or equivalent run in CI).
- [ ] Production environment variables stored in Fly.io secrets, not in env files.
- [ ] Backup encryption verified (Neon backups are encrypted by default; verify the key chain).

### Tenant Data
- [ ] DPA template ready and signed by the design partner before live data flows.
- [ ] Audit log retention policy documented (12 months default; longer for HIPAA-mode tenants).
- [ ] GDPR/CCPA request handler documented (manual for v0; automated by v0.5).
- [ ] Per-tenant data export tooling tested.

### Vendor Accounts
- [ ] Plivo master account billing configured; per-tenant subaccount provisioning automated.
- [ ] Twilio fallback account exists with at least one number, tested via the contract suite.
- [ ] Anthropic API key rotated and tier-2 access requested.
- [ ] Stripe Connect platform account in live mode; webhook endpoint registered.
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
3. **Triage**: read the alert details, check the dashboards, check recent deploys, check the vendor status pages (Plivo, Stripe, Google, Anthropic, Fly.io, Neon, Cloudflare).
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
| Plivo master API key | Annually or on suspected compromise | Rotate in Plivo dashboard, update Fly.io secret, deploy |
| Twilio API key | Annually | Same |
| Stripe Connect platform key | Annually | Rotate in Stripe dashboard, update Fly.io secret, deploy |
| Google OAuth client secret | Annually | Rotate in Google Cloud Console |
| Anthropic API key | Quarterly | Rotate in Anthropic dashboard |
| Postgres connection string | When Neon roles change or compromise | Update via Neon, update Fly.io secret |
| Resend API key | Annually | Rotate, update Fly.io secret |
| Per-tenant Plivo subaccount keys | When tenant churns or compromise | Disable subaccount on Plivo |
| Encryption keys (Signet stub vault) | Per-tenant; rotation requires re-encrypting tenant credentials | Documented separately when v0.1 swaps to real Signet |

Rotation is logged as an event for audit. A documented "rotation completed" checklist confirms everything that depended on the old secret is using the new one.

## Telephony Number Portability

When a tenant churns from reeve and wants to keep their reeve-provisioned number:

1. **Verify** the operator's identity and right to the number (their reeve account).
2. **Initiate** Plivo's number-portability process (LOA — letter of authorization — signed by the operator).
3. **Coordinate** with the operator's destination provider for the actual port-out window (typically 5-10 business days).
4. **Continue** to receive inbound calls during the port-out window; route the operator's old reeve flows to whatever forwarding the operator wants.
5. **Confirm** completion with both operator and Plivo. Mark the number released in reeve's tenant record.

If the operator wants to keep using *their existing* number (which they had before reeve), this is a port-in instead. Same shape, opposite direction; documented separately when first encountered (likely v0.1 or later).

## Procedures Deferred to Code-and-Document

These are listed here so they're not forgotten; they expand into proper executable runbooks under `ops/runbooks/` as v0 progresses:

- **Tenant onboarding**: detailed in [onboarding-flow.md](onboarding-flow.md).
- **Tenant churn / data export**: a tenant can request all their data; runbook spells out the export format and what's included vs. excluded.
- **Apprentice training rollback**: when a per-tenant apprentice update causes correlation regression, runbook for rolling back to the previous checkpoint (v0.5+).
- **Webhook secret rotation when a vendor compromises a key**: emergency runbook; manual today.
- **Operator account recovery when magic-link email is compromised**: founder-mediated recovery process. Document explicitly to avoid social engineering.
