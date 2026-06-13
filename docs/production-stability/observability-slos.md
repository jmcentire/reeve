# Observability SLOs

These are the initial operational objectives for the one-design-partner v0.
They are intentionally narrow and map directly to the alarms, smoke endpoints,
and runbooks already in the repo.

| SLO | Target | Signal | Alert | Owner |
|---|---:|---|---|---|
| Web availability | 99.9% monthly | BetterStack `/health/ready` | 2 consecutive failures -> P1 page | Founder |
| Inbound webhook success | 99.5% over 5 min | structured webhook logs | >5% 5xx -> P1 page | Founder |
| Outbound action success | 99.5% over 5 min | operation_manifest + ship receipts | >5% failures -> P1 page | Founder |
| Queue latency | 95% shipped/held within 30 sec | pg-boss/job logs | >100 pending for 5 min -> P2 | Founder |
| Audit chain integrity | 100% | `/smoke/audit-chain-intact` | any 503 -> P1 page | Founder |
| Tenant isolation | 100% | RLS integration/property tests + security receipts | any production violation -> emergency readonly | Founder |
| Pager acknowledgment | P1 within 5 min | BetterStack/Pushover receipt | missed page -> escalation manual call | Founder |
| Backup recovery | RPO <= 24h, RTO <= 2h | restore drill record | quarterly drill failure -> block launch | Founder |
| LLM cost guard | <= 150% daily baseline | per-tenant spend logs | P3 email + operator review | Founder |
| Review queue depth | <50 pending per tenant | action table | >50 -> operator + founder email | Founder |

## Evidence Required

- BetterStack monitor screenshot or exported monitor id.
- Pager receipt timestamp.
- Sentry alert rule screenshot.
- Smoke endpoint responses from staging and production.
- Quarterly restore drill record.
- Incident postmortems under `ops/incidents/`.

Until those receipts exist, the SLOs are design targets, not achieved service
levels.
