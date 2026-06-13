# Cascade Map

This is the dependency map used during incident triage. A failure is safe only
when the downstream behavior is explicit.

| Dependency | Used by | Failure effect | Containment | Recovery proof |
|---|---|---|---|---|
| Postgres / Neon | all tenant state, queues, events | writes and reads fail | `/health/ready` 503, SCRAM readonly, system_mode emergency-readonly | restore drill, readiness recovery |
| Telnyx | inbound/outbound SMS and voice | customer communication stalls | webhook signature reject, retry/hold, operator fallback number | real SMS/voice walkthrough |
| Gmail / Google Calendar | email and bookings | sync drift | poller logs, system_mode partial hold, manual operator fallback | OAuth walkthrough |
| Stripe Connect | tenant payments | operator payout onboarding blocked | no funds held by Reeve, explicit onboarding error | sandbox/live onboarding receipt |
| Stripe Billing | Reeve subscription entitlement | billing_state stale | verified webhook + atomic dedup/transition | webhook receipt |
| Anthropic | drafts, classification, analyst | no draft or degraded draft | Phase 1 hold / human review, no auto-ship | staging draft walkthrough |
| R2 | recordings / exports | recording persistence unavailable | fail closed on recording save, operator notified | real voice recording retrieval |
| Baton / Covenant / Witness | observability and contracts | degraded governance telemetry | system_mode manual-only or baton-paused | smoke endpoints |
| Sentry / BetterStack | detection only | alerts missed | manual logs + status checks, no automatic safety claim | pager rehearsal |

Review this map after every incident, new vendor integration, or change to
`src/observability/stack-health/`.
