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
  redeploy 2026-06-14T03:20Z through 03:24Z; policy-remediation redeploy
  2026-06-14T03:36Z through 03:38Z; manual DSAR/R2/secret drill
  2026-06-14T03:21Z through 03:25Z; HCP/auth-role deploy and remediation
  2026-06-14T04:04Z through 04:06Z; HCP unknown-outcome deploy
  2026-06-14T04:18Z through 04:19Z.
- Environment: Fly `reeve-staging`, release v41,
  `deployment-01KV25KJN76C2WRDJD27QAEC3N`.
- Runtime-affecting app commit: `d18a13f` (HCP post-create correlation
  quarantine; HCP booking-sync durable reconciler, per-booking projection
  dedupe, auth-role grant catalog; docs-only receipt
  commits follow on main).
- External health/smoke receipt after v41: `/health/live` 200,
  `/health/ready` 200, `/smoke/audit-chain-intact` 200,
  `/smoke/stack-mode-nominal` 200, `/smoke/registries-populated` 200,
  `/smoke/manifest-quarantine-bounded` 200, and
  `/smoke/contract-violations-bounded` 200,
  `/smoke/auth-role-grants` 200.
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
- Schema parity receipt: `make check-staging-schema` returned 73 migrations,
  latest `20260614040000`, and hash
  `8fb2b7c4c66b1298157dcf38cda325bbdeee4e52a101cc3f7eddec38d703f8e0`.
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
- DSAR/export receipt: tenant `c57f8e7d-4087-42f4-8617-9c6010fc5d20`,
  customer `90172fe0-4099-4d6f-bdb6-8daf2ce1ceee`; profile 200, export 200
  with attachment `customer-90172fe0-4099-4d6f-bdb6-8daf2ce1ceee.json`
  containing 1 customer / 1 conversation / 1 message / 0 recordings, delete
  200, then profile 404.
- R2 direct storage receipt: tenant `c57f8e7d-4087-42f4-8617-9c6010fc5d20`,
  customer `1590e579-ae35-459d-b7c8-376d32456fd9`, key
  `recordings/c57f8e7d-4087-42f4-8617-9c6010fc5d20/1590e579-ae35-459d-b7c8-376d32456fd9/manual-r2-proof.txt`;
  wrote bytes `manual r2 proof`, retrieved them, listed the key, deleted it,
  and verified the list was empty.
- Secret rotation receipt: staging `ADMIN_INJECT_TOKEN` set to a new random
  value, `/admin/inject/status` returned 401 without the token and 200 with
  it, then the secret was unset and the route returned 404 after rollout.
- Auth-role grant remediation receipt: v39 initially returned
  `/smoke/auth-role-grants` 503 because staging `reeve_auth` still had blanket
  DML and schema CREATE from the old bootstrap. Re-ran
  `ops/scripts/setup-neon-roles.ts` against the Neon staging owner role,
  rotated Fly `DATABASE_URL` and `AUTH_DATABASE_URL`, and verified v40
  `/smoke/auth-role-grants` 200 with the exact catalogued grants.

- [x] Deploy current main to staging:
      `make pre-deploy && make deploy-staging`.
- [x] Confirm `GET /health/live` returns 200.
- [x] Confirm `GET /health/ready` returns 200.
- [x] Confirm smoke endpoints return 200:
      `/smoke/audit-chain-intact`,
      `/smoke/stack-mode-nominal`,
      `/smoke/registries-populated`,
      `/smoke/manifest-quarantine-bounded`,
      `/smoke/contract-violations-bounded`,
      `/smoke/auth-role-grants`.
- [x] Run the staging pager rehearsal from
      `docs/operations-runbook-skeleton.md`.
- [x] Record BetterStack alert receipt and recovery.
- [x] Record Sentry issue/noise behavior during the rehearsal: zero staging
      issues returned from Sentry project `reeve-1i/node` for the last 24h.
- [x] Run a rollback drill using `ops/runbooks/deploy-rollback.md`.
- [x] Run a Neon restore drill using `ops/runbooks/backup-restore.md`.
- [x] Run a staging secret rotation drill using `ops/runbooks/secret-rotation.md`:
      `ADMIN_INJECT_TOKEN` set/verified/unset and route disappearance confirmed.
- [ ] Reeve alarm page: trigger a real `page-operator` alarm after this release,
      receive the Resend message, open `/operator/witness`, and acknowledge
      the durable Witness decision. Record the receipt in
      `ops/release-evidence.json`.
- [ ] Baton taint page: inject a staging canary through an authenticated Baton
      adapter, confirm `GET /taint` is captured in Reeve's
      `baton_taint_drains`, and acknowledge the resulting page. Record the
      receipt in `ops/release-evidence.json`.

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
- [x] Customer deletion/export: run DSAR path and verify redacted output.
- [x] R2 recording retrieval/cleanup via the real staging R2 bucket.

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
- [ ] Complete `ops/release-evidence.json` for the exact release commit, then
      run `make check-release-evidence`.
- [ ] Founder signs off that production can accept design-partner traffic.

## 30-Day Design Partner Gate

- [ ] Daily review queue used by the operator.
- [ ] No data-loss incidents.
- [ ] No untracked manual workarounds.
- [ ] Weekly check-ins recorded.
- [ ] Operator confirms Reeve is primary operational system.
- [ ] At least 30 days of approve/edit/reject examples captured for apprentice.
