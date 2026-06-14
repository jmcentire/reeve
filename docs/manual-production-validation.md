# Manual Production Validation Checklist

This is the human-executed proof layer. Automated tests prove local behavior;
this file proves deployed behavior with real topology, real credentials, and
real operator workflows.

Deployment constraint: do not deploy Reeve to MEA's GCP account. Reeve-owned
Fly staging (`reeve-staging`) is approved for manual validation. Production is
still unchecked until founder approval.

For every completed step, record:

- date/time and environment;
- commit SHA;
- tenant id;
- vendor artifact id or screenshot URL;
- operator/founder initials;
- any deviation or follow-up task.

## Staging

Receipt block:

- Date/time: 2026-06-14T02:19Z through 02:46Z.
- Environment: Fly `reeve-staging`, release v31,
  `deployment-01KV208C1G51J14YWQNYASE7GV`.
- Runtime-affecting app commit: `c8ffceb`; release v31 was rebuilt after
  subsequent docs-only receipt commits, which do not change the runtime image.
- BetterStack monitor: `4341814`; incident `977854500` started
  `2026-06-14T02:35:00Z`, recovered `2026-06-14T02:40:01Z`.
- Paging receipt: BetterStack timeline item `4220113050` says it sent an email
  to Jeremy McEntire at `admin@reeve.tools` at `2026-06-14T02:35:01Z`.
- Deviation: staging DB was at 63/72 migrations; poller logged missing
  `provisioning_state` until the Neon staging branch was manually migrated to
  72/72. Follow-up: Kindex task `4920917ee6f7`.
- Operator/founder initials: pending.

- [x] Deploy current main to staging:
      `make pre-deploy && make deploy-staging`.
- [x] Confirm `GET /health/live` returns 200.
- [x] Confirm `GET /health/ready` returns 200.
- [x] Confirm smoke endpoints return 200:
      `/smoke/audit-chain-intact`,
      `/smoke/stack-mode-nominal`,
      `/smoke/registries-populated`,
      `/smoke/manifest-quarantine-bounded`,
      `/smoke/contract-violations-bounded`.
- [x] Run the staging pager rehearsal from
      `docs/operations-runbook-skeleton.md`.
- [x] Record BetterStack alert receipt and recovery.
- [x] Record Sentry issue/noise behavior during the rehearsal: zero staging
      issues returned from Sentry project `reeve-1i/node` for the last 24h.
- [ ] Run a rollback drill using `ops/runbooks/deploy-rollback.md`.
- [ ] Run a Neon restore drill using `ops/runbooks/backup-restore.md`.

## Real Integration Walkthroughs

- [ ] Telnyx: real SMS inbound -> conversation -> draft -> approved SMS reply.
- [ ] Telnyx: real voice call -> recording in R2 -> transcript in conversation.
- [ ] Gmail: inbound email -> same customer timeline.
- [ ] Gmail: approved outbound email arrives in the real inbox.
- [ ] Google Calendar: create/reschedule/cancel round-trip.
- [ ] Stripe Connect: operator onboarding link -> returned connected account id.
- [ ] Stripe platform billing: subscription webhook -> billing_state transition.
- [ ] Housecall Pro: create customer/job from approved action, then verify no
      duplicate on retry.
- [ ] QuickBooks sandbox: import customer/invoice/payment, re-run without
      duplication.
- [ ] Stripe import sandbox: import payment/customer, re-run without duplication.
- [ ] Public booking: customer booking -> booking row -> calendar event.
- [ ] Customer deletion/export: run DSAR path and verify redacted output.

## Production

- [ ] Confirm production secrets with `make check-prod-env`.
- [ ] Deploy production with `make deploy-prod CONFIRM=yes`.
- [ ] Confirm health and smoke endpoints from outside Fly.
- [ ] Re-run one real Telnyx SMS and one real voice call.
- [ ] Re-run one real agent review queue path.
- [ ] Re-run one real Stripe Connect onboarding path.
- [ ] Re-run one real Stripe platform billing webhook.
- [ ] Confirm pager route and status page.
- [ ] Confirm backup schedule and restore evidence.
- [ ] Confirm DPA signed before live customer data flows.
- [ ] Founder signs off that production can accept design-partner traffic.

## 30-Day Design Partner Gate

- [ ] Daily review queue used by the operator.
- [ ] No data-loss incidents.
- [ ] No untracked manual workarounds.
- [ ] Weekly check-ins recorded.
- [ ] Operator confirms Reeve is primary operational system.
- [ ] At least 30 days of approve/edit/reject examples captured for apprentice.
