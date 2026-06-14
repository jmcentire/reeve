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

- Date/time: initial rehearsal 2026-06-14T02:19Z through 02:48Z; current-main
  redeploy 2026-06-14T03:08Z through 03:10Z.
- Environment: Fly `reeve-staging`, release v34,
  `deployment-01KV21NMREY6W71P3PDF03MEBJ`.
- Runtime-affecting app commit: `e96d12f` (merged PR #62 F-008 matrix +
  reconciler-deferral fix).
- External health/smoke receipt after v34: `/health/live` 200,
  `/health/ready` 200, `/smoke/audit-chain-intact` 200,
  `/smoke/stack-mode-nominal` 200, `/smoke/registries-populated` 200,
  `/smoke/manifest-quarantine-bounded` 200, and
  `/smoke/contract-violations-bounded` 200.
- BetterStack monitor: `4341814`; incident `977854500` started
  `2026-06-14T02:35:00Z`, recovered `2026-06-14T02:40:01Z`.
- Paging receipt: BetterStack timeline item `4220113050` says it sent an email
  to Jeremy McEntire at `admin@reeve.tools` at `2026-06-14T02:35:01Z`.
- Rollback receipt: release v32 (`k4QVvkG11LgQOHX1pPYNRJL3`) deployed prior
  known-good image `deployment-01KV1Z6WB9VQ2JQ1E6G8J4EV1E`; health/smokes
  stayed green; release v33 (`vOjyazkKK28j5u31YJVlAOVDk`) restored
  `deployment-01KV208C1G51J14YWQNYASE7GV`.
- Neon restore receipt: disposable branch `br-empty-cloud-akkq29hr`
  (`restore-drill-20260614T024950Z`) restored from staging branch
  `br-fancy-waterfall-ak4xau4u` at `2026-06-14T02:48:30Z`; 72/72 migrations,
  1 tenant, 2 events, and event-chain max seq 2 verified; branch deleted after
  proof. RPO target was 76 seconds; RTO was under 60 seconds.
- Schema parity receipt: `make check-staging-schema` returned 72 migrations,
  latest `20260613150000`, and hash
  `6bccd94d89d8ba0661231bae0c5197b84d6961eeb8fe3db8ad1821e1edd756d3`.
- Schema parity negative rehearsal: a temporary 71-migration local manifest
  (missing `20260613150000`) returned exit 1 against staging before any deploy,
  with expected hash `e1ece5700280ffc58d36b0cfaaeb7411bc3b76b6613e2f3c6e5a9a5f1152ad9c`
  versus actual hash `6bccd94d89d8ba0661231bae0c5197b84d6961eeb8fe3db8ad1821e1edd756d3`.
- Deviation: staging DB was at 63/72 migrations; poller logged missing
  `provisioning_state` until the Neon staging branch was manually migrated to
  72/72. Follow-up closed by Kindex task `4920917ee6f7`: deploy now fails
  before promotion unless the target DB exactly matches the local migration
  manifest.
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
- [x] Run a rollback drill using `ops/runbooks/deploy-rollback.md`.
- [x] Run a Neon restore drill using `ops/runbooks/backup-restore.md`.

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
