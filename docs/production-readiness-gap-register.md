# Reeve Production-Readiness Gap Register

**Generated:** 2026-06-13 from a repo-only review of Reeve, its local tests, Fly
configuration, production-stability roadmap, launch checklist, and the MEA
production-readiness artifact shape.

**Claim boundary:** this is not a production-readiness certification. It is the
current evidence-backed register for the one-design-partner v0 scope. No live Fly
deploy, secret inspection, pager rehearsal, restore drill, or vendor-console
verification was performed in this review.

## Verdict

Reeve has a serious local safety substrate: RLS-backed tenant isolation, an
append-only event chain, real Postgres integration tests, prompt-injection
simulation coverage, containment matrices, smoke endpoints, alarm declarations,
and a local pre-deploy gate. It may be valuable enough for a tightly supervised
design-partner pilot, but it is not yet honest to claim production-grade
readiness or to run unattended live traffic without explicit founder acceptance
of the P0 gaps below.

The current execution checklist is
[`docs/release-readiness-checklist.md`](release-readiness-checklist.md). This
register remains the gap analysis; the checklist is where each gap gets a
checkmark, receipt, or explicit defer.

The remaining critical path is operational evidence, not another large feature
set: prove deploy promotion behavior, alert receipt, backup restore, vendor
credentials, legal/compliance artifacts, and the actual production runbooks.

## Status Terms

| Term | Meaning |
| --- | --- |
| Implemented | Source and tests exist in the default path. |
| Partial | Source exists, but proof is local-only, incomplete, or intentionally scoped. |
| Open | Missing source, missing evidence, or blocked on a human/vendor action. |
| External | Cannot be closed by code alone. |

An open P0 blocks an unattended production-grade claim. A tightly supervised
design-partner pilot may defer a reversible, observable P0 only with explicit
founder acceptance recorded in the launch checklist or Kindex.

## Critical Path

1. Deploys need a real pre-promotion environment gate plus a documented rollback
   path when post-deploy readiness/smoke fails.
2. Monitoring must be live: BetterStack, Sentry, pager routing, alert injection,
   and acknowledged receipt.
3. Production data safety needs a real Neon restore drill, secret rotation proof,
   and an explicit decision on the v0 Signet stub boundary.
4. The new runbooks must be rehearsed with receipts for deploy rollback,
   incident response, data rights, tenant provisioning, restore, and rotation.
5. Compliance claims need an honest matrix and control-evidence register instead
   of scattered future-tense references.

## Gap Register

| Area | Current evidence | Gap | Severity | Done looks like |
| --- | --- | --- | --- | --- |
| Deploy promotion | `make pre-deploy` runs preflight, ledger dry-run, lint, type-check, unit tests, and build. Fly configs now run `release_command = 'node dist/bin/check-prod-env.js'` before promotion. | `verify-live` runs after promotion, so readiness/smoke failure is detection, not prevention. No documented automatic rollback or canary soak exists. | P0 | Staging drill proves a bad env aborts before promotion; a bad readiness/smoke deploy is rolled back with a documented procedure; promotion strategy is explicitly chosen and justified. |
| Health semantics | `/health/live` is no-I/O liveness; `/health/ready` is DB readiness; Fly and Docker now probe `/health/live`; BetterStack is intended to probe readiness. | Docker/Fly semantics are now aligned, but BetterStack monitor creation and pager receipt remain unchecked. | P0 | BetterStack monitor exists, pages on injected readiness failure, recovers after clear, and receipt is recorded. |
| CI and change control | `make verify` and `.githooks/pre-push` enforce local lint, type-check, unit, build; integration/e2e run only when Postgres is reachable. CLAUDE.md intentionally documents no remote CI for one developer. | Older docs still require GitHub Actions and branch protection. Local-only verification is not independently attested and can be bypassed with `--no-verify`. | P1 now, P0 when team or external audit grows | Either update docs to the local-only policy with explicit trigger dates, or restore remote CI and branch protection before multi-developer or audit-facing work. |
| Observability and SLOs | Sentry wiring, structured logs, alarm registry, smoke watcher, stack-health aggregator, and `docs/production-stability/observability-slos.md` exist. | No live alert acknowledgment evidence; no proven external uptime monitor; no production dashboard receipt. | P0 | Pager rehearsal against staging; recorded alert receipt; production monitor status captured. |
| Runbooks | `docs/operations-runbook-skeleton.md`, containment-failure runbook, and executable procedures under `ops/runbooks/` exist for deploy rollback, DB restore, secret rotation, incident response, data rights, and tenant provisioning. | No rehearsal evidence yet; vendor outage and break-glass procedures still need explicit receipt paths. | P0 | Run each runbook once in staging or a sandbox and attach command output, owner, rollback, and rehearsal evidence. |
| Backup and recovery | Launch checklist requires Neon backup restore before launch; runbook describes PITR and R2 recovery. | No restore-drill evidence in repo; no recorded RPO/RTO proof. | P0 | Restore a Neon backup into a sibling DB, run schema/invariant checks, and record timestamp, commit, data sample, RPO, and RTO. |
| Secret custody | Production validator checks required secrets, live/test key shapes, R2, OAuth, admin-inject token, and Signet stub length. | v0 still uses `src/signet/stub.ts`: one Fly secret plus DB compromise decrypts all tenant credentials. This is documented as acceptable only for the design-partner phase. | P0 for tenant two, P1 for one design partner | Founder explicitly accepts the v0 threat model for one tenant; v0.1 replaces the stub with real Signet before tenant two. Rotation rehearsal and re-encryption procedure are proven. |
| Compliance evidence | Compliance component architecture, risk register, DPA/BAA notes, retention policy, and privacy/deletion procedures exist. | No compliance readiness matrix, control-to-evidence register, DPA template evidence, BAA status, legal review evidence, or SBOM/secret-scan artifact. | P0 for regulated tenants, P1 for non-regulated design partner | Publish a scoped matrix stating implemented/partial/open controls and external dependencies. Attach DPA/BAA/legal artifacts before any regulated data flows. |
| Tenant provisioning/admin | `src/jobs/provision-tenant.ts` handles Telnyx resources and signet storage; onboarding is concierge-heavy by design; the platform-admin console exists. | Suspend/offboard, break-glass, support impersonation, and live audit receipts are still open. | P1 | Define tenant-admin versus platform-admin authority, then build only the minimal audited control plane needed for the next tenant. |
| Code quality | Code-pattern audit scanned 2,347 chunks: 0 orphan candidates, 300 duplicate candidates, 209 risk chunks. Most duplicates are generated contracts/tests; highest-complexity hotspots are simulation runner, operator/auth routes, adapters, and env validation. | No targeted complexity budget or refactor plan yet. Scanner output is candidate evidence, not proof. | P1 | Confirm hotspots by reading callers, then refactor only the highest-risk paths with behavior-preserving tests. |
| Continuous artifacts | `cascade-map.md`, `stack-dependency-failure-modes.md`, and `observability-slos.md` now exist under `docs/production-stability/`. | They have no deployment or incident evidence appended yet. | P1 | Keep each artifact current, with each deployment or incident updating the relevant evidence. |
| Live feature proof | Unit, integration, e2e, simulation, containment, and smoke tests are strong locally. | No live vendor-sandbox proof in this review; no full production path proof for Telnyx, Stripe, Google, R2, or real Anthropic behavior. | P0 before live customer traffic | Run staging walkthroughs for each supported path, capture receipts, and separate sandbox proof from production proof. |

## Engineering Decisions From This Review

- Fly `release_command` is the pre-promotion environment gate. It runs with target
  app secrets and aborts the deploy on a non-zero validator exit.
- `/health/live` is liveness only. `/health/ready` and `/smoke/*` are readiness and
  semantic checks, and the current `verify-live` script is post-deploy detection.
- Local-only CI is an intentional current policy, not automatically a defect. The
  defect is stale docs that still promise GitHub Actions and branch protection.
- Reeve should not claim MEA-level production maturity until its artifact spine is
  present and the live evidence is attached.

## Next Work

1. Run the staging pager rehearsal and capture evidence.
2. Run deploy/rollback and restore drills with receipts.
3. Write the compliance/control-evidence artifact and attach legal/vendor receipts.
4. Decide whether v0 permits the Signet stub for the first design partner.
5. Cross-review the admin/provisioning design before building a control plane.
