# Reeve Feature Inventory

This matrix is the feature-level companion to
`docs/release-readiness-checklist.md`. A row is only marked complete when the
implementation, design record, automated tests, and any required manual proof
are all named explicitly.

Legend:

- `[x]` implemented and locally evidenced.
- `[-]` implemented in an open PR or requires a merge before counting.
- `[ ]` missing, deferred, or requires live/manual evidence.
- `N/A` outside the bounded v0 scope.

Deployment constraint: do not deploy Reeve to MEA's GCP account. Manual proof
rows stay unchecked until Reeve has its own approved target.

| Feature / surface | Design / record | Implementation | Automated evidence | Manual proof | Status |
| --- | --- | --- | --- | --- | --- |
| Phase model, review classes, hypervisor | `docs/architecture.md`, `docs/test-strategy.md` | `src/hypervisor/`, `src/agents/` | `tests/unit/hypervisor.test.ts`, `tests/integration/hypervisor/policies.test.ts` | Real approve/edit/reject operator loop | [x] local / [ ] live |
| Tenant isolation and RLS | `docs/architecture.md`, `docs/production-stability/containment-capability-matrix.md` | `db/migrations/*tenant*`, `src/persistence/tenant-context.ts` | `tests/integration/persistence/rls.test.ts`, `tenant-isolation.property.test.ts`, `rls-meta-guard.test.ts` | Cross-tenant attack rehearsal on deployed DB | [x] local / [ ] live |
| Append-only events and audit chain | `docs/unified-decision-event-schema.md` | `src/persistence/events.ts`, `src/persistence/event-chain.ts` | `event-chain.test.ts`, `event-immutability.test.ts`, `verify-event-chains.test.ts` | Export and verify a real tenant chain receipt | [x] local / [ ] live |
| Signet capability boundary | `docs/agent-isolation.md`, `docs/compliance-components.md` | `src/signet/`, `src/jobs/outbound-action.ts` | `signet/stub.test.ts`, `signet/token-refresh.test.ts`, outbound-action tests | Real Signet integration acceptance | [x] stub / [ ] live |
| Ship-time re-decision and SCRAM | `docs/architecture.md`, `docs/production-stability/cascade-map.md` | `src/jobs/outbound-action.ts`, `src/observability/scram/` | `outbound-action*.test.ts`, `system-mode-load-bearing.test.ts` | Trigger readonly and verify held actions | [x] local / [ ] staging |
| Policy-unavailable remediation | `docs/release-readiness-checklist.md`, `docs/architecture.md` | `src/hypervisor/policies.ts`, `src/jobs/outbound-action.ts`, `src/persistence/actions.ts`, `src/persistence/tickets.ts` | `fail-closed.test.ts`, `tickets.test.ts`, `outbound-action-tenant-authority.test.ts` | Real operator ticket plus policy repair on staging | [x] local / [ ] live |
| Outbound idempotency and unknown-outcome quarantine | `docs/release-readiness-checklist.md` | `src/jobs/outbound-action.ts`, `src/observability/operations/`, `src/persistence/operation-manifest.ts` | `outbound-action-idempotency.test.ts`, `ship-reconcile.test.ts`, `outbound-action.test.ts` | Real vendor ambiguity and operator-resolution drill | [x] local / [ ] live |
| Operator auth and magic links | `docs/architecture.md` | `src/web/auth/`, `src/persistence/sessions.ts`, `magic-links.ts` | `auth-http.test.ts`, auth integration tests | Real email delivery and login | [x] local / [ ] live |
| Roles, invites, team management | `docs/role-and-scenarios.md` | `src/web/operator/roles.ts`, `team.ts`, invite persistence | `roles-page.test.ts`, `team-management.test.ts`, role integration tests | Invite a real second operator | [x] local / [ ] live |
| Operator chat and analyst | `docs/role-and-scenarios.md` | `src/web/operator/chat.ts`, `analyst.ts`, `src/agents/operator.ts`, `business-analyst.ts` | `operator-chat.test.ts`, `analyst.test.ts`, agent integration tests | Real operator daily-use session | [x] local / [ ] partner |
| Review queue and apprentice feedback | `docs/apprentice-tool-routing.md`, `docs/apprentice-generalization.md` | `src/web/operator/review-queue.ts`, `src/apprentice/` | `review-queue.test.ts`, `pricing-review-flow.test.ts`, apprentice tests | 30 days of real correction examples | [x] local / [ ] partner |
| Public profile and booking | `docs/onboarding-flow-design.md`, `docs/onboarding-flow.md` | `src/web/public/`, booking persistence | `public-profile.test.ts`, `booking.test.ts`, `booking-submit.test.ts` | Real public booking to calendar | [x] local / [ ] live |
| Notifications and morning summary | `docs/architecture.md` | `src/notifications/`, `src/jobs/morning-summary.ts` | `notifications.test.ts`, `publisher.test.ts`, `morning-summary.test.ts` | Real email/SMS notification receipt | [x] local / [ ] live |
| Telnyx SMS and voice intake | `docs/voice-and-training-corpus.md`, `ops/smoke-tests/voicemail.md` | `src/adapters/telephony/telnyx.ts`, `src/jobs/inbound-sms.ts`, `inbound-voice.ts` | `telnyx.test.ts`, `inbound-sms.test.ts`, `inbound-voice.test.ts`, `telnyx-webhook.test.ts` | Real SMS, voice recording, transcript | [x] local / [ ] live |
| Gmail and Calendar | `docs/architecture.md` | `src/adapters/email/`, `src/adapters/calendar/`, poll jobs | Gmail/Calendar integration tests | Real OAuth, inbound/outbound, round-trip | [x] local / [ ] live |
| QuickBooks, Stripe imports, CSV import | `docs/build-plan.md` | `src/adapters/imports/`, import jobs | QBO/Stripe/CSV integration tests | Real sandbox import and rerun dedup | [x] local / [ ] sandbox |
| Housecall Pro sync | `docs/fsm-adapter-adr.md` | `src/adapters/fsm/housecallpro.ts`, `sync-booking-to-fsm.ts`, `reconcile-booking-sync.ts` | `outbound-action-fsm-sync.test.ts`, `reconcile-booking-sync.test.ts`, `fsm-rls.test.ts`; PR #65 post-create local-link quarantine regressions | Real HCP credential + retry dedup | [x] local / [ ] live |
| Stripe Connect operator onboarding | `docs/cost-projection.md` | `src/adapters/payments/stripe-connect.ts`, `src/web/auth/stripe-routes.ts` | `stripe-connect.test.ts`, `stripe-connect-idempotency.test.ts` | Real sandbox onboarding link and return | [x] sandbox local / [ ] live |
| Platform billing webhook | `docs/release-readiness-checklist.md` | `src/web/webhooks/stripe-billing.ts`, `src/jobs/process-stripe-billing-webhook.ts` | billing unit/integration/e2e tests on merged main | Real Stripe webhook receipt | [x] local / [ ] live |
| SaaS signup, onboarding, tenant lifecycle | `docs/settled-bounded-artifact-plan.md`, `docs/onboarding-flow-design.md` | `src/web/saas/`, `src/jobs/provisioning-service.ts`, tenant lifecycle persistence | `saas-self-serve-signup.test.ts`, `onboarding.test.ts`, tenant lifecycle tests | Real founder signup and pending activation | [x] local / [ ] live |
| Provisioning-ready authority and order recovery | `docs/release-readiness-checklist.md` | `src/domain/tenant-lifecycle.ts`, `src/jobs/provisioning-service.ts`, `src/jobs/provision-tenant.ts` | provisioning unit/integration tests, `provision-tenant.test.ts` order/assign recovery regressions on merged main | Real number provisioning before ready | [x] local / [ ] live |
| Platform admin console | `docs/settled-bounded-artifact-plan.md` | `src/web/admin/console.tsx` | `super-admin-console.test.ts`, `platform-admin.test.ts` | Real admin action audit | [x] local / [ ] live |
| Compliance: HIPAA/TCPA/DSAR | `docs/compliance-components.md` | `src/compliance/`, `src/persistence/customer-compliance.ts` | HIPAA/TCPA integration tests, `customer-compliance.test.ts` | Real DSAR/export and legal signoff | [x] local / [x] staging DSAR / [ ] legal |
| Simulation and adversarial harness | `docs/simulation-harness.md` | `src/simulation/`, scenario files | injection, vertical, HIPAA, worker, cross-tenant simulation tests | Expand with partner transcripts | [x] local / [ ] partner |
| Observability, alarms, canaries, stack health | `docs/production-stability/observability-slos.md`, `docs/production-stability/stack-dependency-failure-modes.md` | `src/observability/`, `src/alarms/`, `src/canary/` | observability integration tests, smoke e2e | Pager rehearsal, BetterStack receipt, Sentry review | [x] local / [x] staging |
| Operations and runbooks | `ops/runbooks/`, `docs/operations-runbook-skeleton.md` | Makefile gates, deploy scripts, restore/rotation runbooks | `check-prod-env.test.ts`, preflight tests | Deploy, rollback, restore, rotation drills | [x] docs/local / [ ] live |
| Routing, inventory, deep FSM logistics | `docs/research/*`, `docs/job-function-roadmap.md` | Limited current primitives only | `job-routing.test.ts` | N/A until a vertical expansion is chosen | N/A v0 |
| Marketing, reviews, lead generation | `docs/research/competitive-landscape-adjacencies-gemini.md` | Beta interest and demo only | `beta-interest.test.ts`, `demo-chat.test.ts` | N/A until expansion decision | N/A v0 |

## Current Interpretation

The implementation is broad enough that "all features are done" would be
misleading. The local code and tests cover most of the bounded architecture.
The missing proof is live topology, real vendor credentials, operational
rehearsal, legal acceptance, and design-partner daily use.
