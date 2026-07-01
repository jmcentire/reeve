# Reeve Release Readiness Checklist

This is the current source of truth for whether Reeve is ready to claim
"done." A checkbox is only checked when there is source code, a test result, a
deployment receipt, a vendor-console artifact, or a written sign-off that can
be pointed at.

**Snapshot:** 2026-06-16
**Current branch:** `main` (verify with `git rev-parse --short HEAD`)
**Open PRs:** none; #65 (`codex/hcp-unknown-outcome-quarantine`) merged as
      `d18a13f` at 2026-06-14T04:17:16Z.
**Current local evidence:** `make verify` passed 61 files / 594 tests;
`make test-integration` passed 127 files / 959 tests; `make test-e2e` passed
20 files / 124 tests; `make pre-deploy` passed its code and dependency-audit
gates. `make check-release-evidence` intentionally blocks production until
the candidate commit has live page, taint, custody, and legal receipts.
Staging Fly release v41 remains the last recorded deployed receipt for runtime
commit `d18a13f`; this worktree has not been deployed.

**Deployment constraint:** do not deploy Reeve to MEA's GCP account. Reeve-owned
Fly staging (`reeve-staging`) is the approved manual-validation target.
Production remains unchecked until founder approval.

## Status Legend

- `[x]` implemented and evidenced now.
- `[-]` implemented in an open PR or documented but not merged/proven.
- `[ ]` not done or requires live/manual evidence.
- `N/A` not in v0 scope.

## Gate 1: Design And Scope

- [x] Architecture, phase model, hypervisor, tenant isolation, Signet boundary,
      event log, and vertical-agnostic constraints are documented in
      `docs/architecture.md`.
- [x] Product scope, sprint exits, design-partner gate, and v0/v0.5/v1 boundaries
      are documented in `docs/build-plan.md` and
      `docs/sprint-deliverables.md`.
- [x] Micro-business pain analysis, competitive scan, Reeve architecture
      assessment, and gap analysis are recorded under `docs/research/`.
- [x] Production-readiness and foundation gap registers exist:
      `docs/production-readiness-gap-register.md` and
      `docs/foundation-gap-register.md`.
- [x] The MEA-level readiness claim boundary is explicit: local green tests are
      not a production certification.
- [x] This checklist is the canonical completion artifact.
- [x] Feature inventory matrix exists in `docs/feature-inventory.md`; every
      implemented surface has design, code, automated-test, and manual-proof
      columns.

## Gate 2: Core Safety Spine

- [x] Tenant isolation uses FORCE RLS, tenant context guards, and integration
      tests for cross-tenant reads/writes.
- [x] Events are append-only with hash-chain verification and grant tests.
- [x] Signet capability preflight exists and deny-by-default metadata is tested.
- [x] OAuth preflight uses the same refresh window as dispatch: a near-expiry
      access token without a refresh token is denied before adapter dispatch,
      while refreshable tokens remain allowed. Evidence: merged PR #57,
      `stub.test.ts` + `token-refresh.test.ts`.
- [x] Ship-time hypervisor re-decision exists; stale propose-time decisions are
      not sufficient to ship.
- [x] System mode is load-bearing at ship time and SCRAM remains the total write
      override.
- [x] Operation manifest, ship lease, reconciler, and crash-boundary tests exist.
- [x] Distinct denial receipts exist for policy unavailable, capability denied,
      security denied, and tenant authority denied.
- [x] Policy-unavailable handling is fail-closed for unreadable policy values
      (`null`, scalars, missing/non-boolean `enabled`) and active unknown keys;
      one high-priority remediation ticket is coalesced per blocked action,
      human-approved actions get a durable 60-second ship-lease backoff, and
      auto-shipped actions return to human review. Evidence:
      `fail-closed.test.ts`, `tickets.test.ts`, and `outbound-action-tenant-authority.test.ts`.
- [x] Dependency boundaries are enforced by dependency-cruiser.
- [x] F-008 risk-class matrix is merged: degraded-mode behavior now uses
      action risk-class x required-governance dependencies, SCRAM remains the
      only total write override, and reconciler recovery re-runs current gates
      without converting a pre-dispatch safety deferral into failure. Evidence:
      merged PR #62, `degraded-mode-gate.test.ts`,
      `system-mode-load-bearing.test.ts`, and `ship-reconcile.test.ts`.
- [x] F-006/F-007 outbound post-dispatch unknown-outcome recovery is now
      fail-closed for the shipper: a durable `dispatch_attempted_at` marker
      distinguishes pre-dispatch failures from ambiguous post-dispatch outcomes;
      ambiguous outcomes become `unknown_outcome` + quarantined and cannot
      auto-retry. Evidence: merged PR #56, outbound idempotency + reconciler
      regression tests.
- [x] Provisioning retry persists the Telnyx order cursor before/after the
      order boundary, probes owned-but-unassigned numbers during reconcile,
      and resumes assign/vault repair without a second paid order. Ambiguous
      order responses quarantine instead of auto-retrying. Evidence: merged
      PR #60, `provision-tenant.test.ts` regressions.
- [x] HCP post-create local correlation failures are fail-closed: dispatch
      markers move immediately before `createCustomer` / `createJob`; if HCP
      returns an id but `linkCustomerToFsm` / `linkJobToFsm` fails, the action
      becomes `unknown_outcome` + manifest quarantined and cannot auto-retry.
      Evidence: merged PR #65, `outbound-action-fsm-sync.test.ts` customer-link
      and job-link regressions.

## Gate 3: Operator Product Surface

- [x] Operator auth, magic links, sessions, invites, roles, and operator chat
      have unit/integration/e2e coverage.
- [x] Review queue, approve/edit/reject flow, apprentice feedback capture, and
      pricing review flow have e2e coverage.
- [x] Public booking, public profile, customer profile, notifications, analyst,
      team management, and onboarding surfaces have e2e coverage.
- [x] Agent roles exist for receptionist, scheduler, logistics, pricing
      bootstrap, business analyst, operator, summarizer, and inbound classifier.
- [x] Simulation coverage includes prompt injection, HIPAA/TCPA, cross-tenant
      isolation, vertical gates, weather gates, and worker/marketing scenarios.
- [ ] Live operator workflow proof is not recorded: real inbound message ->
      draft -> review -> approved outbound response on staging or production.
- [ ] Design-partner daily-use proof is not recorded.

## Gate 4: Integrations

- [x] Telnyx webhook verification, inbound SMS/voice ingestion, number
      provisioning, and R2 recording paths have local tests.
- [x] Gmail inbound/outbound, Google Calendar ingest/polling, QuickBooks import,
      Stripe import, Housecall Pro sync, Stripe Connect sandbox, and web scrape
      adapters have local tests.
- [x] Stripe Connect sandbox integration passed locally during the current
      merged-main integration run.
- [ ] Telnyx production account, number, messaging profile, voice config, and
      real phone walkthrough are not recorded.
- [ ] Gmail/Calendar production OAuth walkthrough is not recorded.
- [ ] QuickBooks production approval is deferred.
- [ ] Housecall Pro live credential path is not recorded.
- [x] Direct Stripe platform billing webhook path is merged with atomic
      deduplication, transition, audit, and mapping updates.
- [ ] Real Stripe platform billing sandbox/live webhook receipt is not recorded.

## Gate 5: Control Plane And Billing

- [x] Tenant lifecycle state machines, platform-admin console, pending-only
      self-serve signup, and onboarding are merged and covered.
- [x] Effective external authority composes status, provisioning, billing,
      security, and system-mode gates.
- [x] Provisioning `ready` authority is gated by provisioning evidence and
      self-serve actors are bound to one session tenant.
- [x] Herald runtime billing coupling is removed; direct Stripe webhook handling
      performs atomic dedup + transition + audit + mapping updates.
- [x] Billing-state default hardening: new tenants are inserted with
      `billing_state='none'`; legacy column default remains only for the
      migration backfill, and fixtures opt into `active` explicitly.
- [x] Security-state is DERIVED from observed Signet credential presence
      (credential-health verifier + a */30min reconcile cron); a fresh tenant is
      fail-closed `keys_missing` until verified, and required credentials are
      channel-derived (the `skip_inbox_calendar` opt-out drops the email
      requirement). The F-001 capability preflight remains the live per-send
      gate. Evidence: PR #55 — unit `credential-health.test.ts` + integration
      `security-state-health.test.ts` (revoked cred → keys_missing → authority
      denied; fresh-tenant fail-closed; SMS-only opt-out).

## Gate 6: Observability And Operations

- [x] Structured logs, Sentry wiring, alarm registry, canary registry, smoke
      endpoints, stack-health aggregator, SCRAM readonly mode, and local alert
      tests exist.
- [x] Fly liveness/readiness semantics are documented and `/health/live` versus
      `/health/ready` is separated correctly.
- [x] `make pre-deploy`, `check-prod-env`, smoke docs, containment matrix,
      cascade map, SLOs, failure-mode map, and runbooks exist in this repo.
- [x] Dependency audit is enforced by `make audit-prod` and included in
      `make pre-deploy`. On 2026-06-16, `npm audit` and
      `npm audit --omit=dev` both returned zero vulnerabilities after updating
      `@sentry/node` to `10.58.0`, which resolves OpenTelemetry Core `2.8.0`.
- [x] Dev-toolchain audit is clean: `vitest@4.1.8` pulls fixed
      `vite@8.0.16` / `esbuild@0.28.1`. Vitest 4 config migration is recorded
      in `vitest.config.ts`, and unit/integration/e2e passed after the upgrade.
- [x] BetterStack staging monitor exists: monitor `4341814` checks
      `GET https://staging.reeve.tools/health/ready` every 180s. Incident
      `977854500` started on injected 503s at `2026-06-14T02:35:00Z` and
      recovered at `2026-06-14T02:40:01Z`.
- [x] Configured paging-channel receipt is recorded: BetterStack incident
      timeline item `4220113050` says it sent an email to Jeremy McEntire at
      `admin@reeve.tools` at `2026-06-14T02:35:01Z`.
- [x] Staging deploy receipt is recorded: Fly release v41
      (`deployment-01KV25KJN76C2WRDJD27QAEC3N`) is the current healthy release
      after deploying runtime-affecting app commit `d18a13f` (docs-only receipt
      commits follow on main); external `GET /health/live`,
      `GET /health/ready`, and all eight documented `/smoke/*` endpoints
      returned 200 after promotion and auth-role grant remediation.
- [x] Deploy path schema-parity gate is automated: `make deploy-staging` and
      `make deploy-prod` now run an exact `schema_migrations` manifest check
      before Fly promotion. Staging proof: `make check-staging-schema` returned
      73 migrations, latest `20260614040000`, and hash
      `8fb2b7c4c66b1298157dcf38cda325bbdeee4e52a101cc3f7eddec38d703f8e0`.
      Negative rehearsal: a temporary 71-migration local manifest exited 1
      against staging before deploy.
      The gate intentionally does not auto-migrate; owner-role migrations remain
      a deliberate runbook step.
- [ ] Production deploy of the current merged commit is not recorded.
- [x] Staging Neon restore drill and RPO/RTO evidence are recorded:
      `br-empty-cloud-akkq29hr` restored from staging at
      `2026-06-14T02:48:30Z`, verified 72/72 migrations plus representative
      rows, then deleted; RPO target 76 seconds, RTO under 60 seconds.
- [x] Staging secret rotation rehearsal is recorded: `ADMIN_INJECT_TOKEN` was
      set to a new random value on staging, `/admin/inject/status` returned
      401 without the token and 200 with it, then the secret was unset and the
      route returned 404 after rollout. Current release v37 is healthy and
      `fly secrets list -a reeve-staging` no longer shows the token.
- [x] Staging rollback drill is recorded: release v32 deployed the prior
      known-good image, health/smokes stayed green, and release v33 restored
      the current image.
- [ ] Remote CI / branch protection is intentionally absent for one developer,
      but this must be revisited before a larger team or external audit.
- [ ] Production deploy is mechanically blocked by
      `ops/release-evidence.json` until the candidate commit records an
      acknowledged Reeve page delivery, a Baton taint-canary page, the
      accepted/replaced Signet custody boundary, and legal/design-partner
      authorization. The same manifest has a separate 30-day gate before an
      enterprise-maturity claim (`make check-enterprise-evidence`).

## Gate 7: Compliance And Legal

- [x] HIPAA/TCPA code gates, privacy/deletion flows, compliance components,
      retention policy, and DPA/BAA notes exist.
- [x] Customer deletion/export e2e coverage exists locally.
- [x] Control evidence is organized in the checklist and runbooks rather than
      scattered future-tense references.
- [ ] DPA template legal review and design-partner signature are not recorded.
- [ ] BAA status, regulated-tenant scope, SBOM/secret-scan artifact, and legal
      review evidence are not recorded.
- [ ] Signet stub risk acceptance is not recorded for the first design partner.
- [ ] Real regulated-data flow is not allowed until the regulated-tenant matrix
      is explicitly signed off.

## Gate 8: Manual Production Validation

The manual proof sequence is tracked in
`docs/manual-production-validation.md`.

- [x] Manual proof is explicitly blocked on a Reeve-owned or separately
      approved deployment target; it must not use MEA's GCP account.

- [x] Staging deploy current commit.
- [x] Health, smoke, and pager rehearsal: health/smoke are green; BetterStack
      down/recovery, paging email, and zero Sentry false-positive issues are
      recorded.
- [ ] Telnyx real SMS and voice.
- [ ] Gmail inbound/outbound and Calendar round-trip.
- [ ] Stripe Connect real sandbox/live onboarding.
- [ ] Stripe platform billing webhook receipt.
- [ ] Review queue real message -> approved outbound.
- [ ] QBO/Stripe import walkthrough.
- [x] R2 recording retrieval/cleanup: staging direct R2 proof wrote
      `recordings/c57f8e7d-4087-42f4-8617-9c6010fc5d20/1590e579-ae35-459d-b7c8-376d32456fd9/manual-r2-proof.txt`,
      retrieved bytes `manual r2 proof`, listed the key, then deleted it and
      verified the list was empty. Telnyx voice ingestion remains unchecked.
- [x] DSAR/export walkthrough: staging tenant
      `c57f8e7d-4087-42f4-8617-9c6010fc5d20`, customer
      `90172fe0-4099-4d6f-bdb6-8daf2ce1ceee`; profile 200, export 200 with
      JSON attachment containing 1 customer / 1 conversation / 1 message /
      0 recordings, delete 200, then profile 404.
- [x] Backup restore drill.
- [x] Secret rotation drill: staging `ADMIN_INJECT_TOKEN` set/verified/unset
      with route disappearance confirmed; current v37 health/smokes green.
- [ ] Production deploy and founder sign-off.
- [ ] 30 consecutive design-partner days with zero data-loss incidents.

## Current Verdict

Reeve is locally well-tested and has a serious safety substrate. It is not done
in the sense of production certification. The remaining work is mostly
evidence, live integration proof, operational rehearsal, and a few explicitly
tracked hardening gaps. The next honest milestone is:

1. finish the remaining staging manual checklist receipts;
2. decide whether the remaining hardening follow-ups are pilot blockers;
3. only then decide whether production design-partner traffic is allowed.

## Tracked Engineering Follow-Ups

These are active Kindex tasks, not silently dropped caveats. They are not all
equally blocking for a supervised first design partner; the pilot/blocker
classification is an explicit next decision.

- [x] F-008 risk-class degraded-mode matrix:
      `83c2f89aff5d` (merged PR #62; current-mode reconciler deferral
      regression included).
- [x] F-007d provisioning retry order-number-to-assignment crash window:
      `52d9f60cfb8d` (merged PR #60).
- [x] F-006/F-007 post-dispatch unknown-outcome recovery:
      `fa85ed73694c` (merged PR #56).
- [x] Billing-state stub hardening for new tenants:
      `3fd7b6ba0583`.
- [x] Security-state semantics / observed credential health:
      `69d1858ffdd1` (merged PR #55 — derived from Signet credential presence;
      fail-closed fresh tenants; channel-derived required creds).
- [x] OAuth refresh concurrency and rotated-token hardening:
      `1635d3d59f99` (per-tenant/vendor transaction-scoped advisory lock,
      re-read-after-lock coalescing, atomic access+refresh token writes,
      typed re-auth failure, and concurrent/rollback regressions).
- [x] OAuth preflight parity with refresh-window behavior:
      `bcee77cdbd03` (merged PR #57).
- [ ] Signet production hardening before tenant two:
      `be7e3f69519a`.
- [x] Policy-unavailable operator remediation and malformed-policy handling:
      `bf570588efb8`, `4f7db29e0d82` (unreadable JSONB values fail closed,
      remediation tickets dedupe by action, and held actions use a durable
      60-second ship-lease backoff instead of waiting for the 5-minute crash
      lease).
- [x] Unsupported action types fail explicitly instead of becoming no-op
      success: `f52038c51438` (security.unsupported_action_type receipt +
      terminal action failure; reconciler no longer marks missing-handler
      manifests done).
- [x] Booking-to-Housecall Pro durable sync intent:
      `40a3718ecc1e` (merged PR #64; all still-scheduled HCP bookings missing a
      sync action are reconciled without a 24h expiry window; one projection
      intent per tenant/booking is enforced by DB unique index; 48h and
      concurrent-dedupe regressions included).
- [x] HCP createCustomer/createJob vendor unknown-outcome recovery:
      `513edf4bc0ff` (merged PR #65; HCP post-create local-link failures
      become `unknown_outcome` + manifest quarantined with no auto-retry;
      customer-link and job-link regressions prove one vendor create call).
- [x] Auth-role least-privilege grant audit:
      `70c06f0afe4c` (merged `07d3f3d`; real `reeve_auth` test-role harness,
      exact grant catalog, `/smoke/auth-role-grants` runtime drift check, and
      staging role remediation/secret rotation recorded under v40).
- [x] Dev-toolchain security upgrade for the remaining five dev-only audit
      advisories: `5a06c35806e8` (`vitest@4.1.8`; audit clean).
- [x] Deploy schema-parity gate before staging/prod promotion:
      `4920917ee6f7` (exact manifest parity gate in `ops/scripts/check-fly-schema-parity.ts`).
