# Stack Dependency Failure Modes

| Dependency | Failure mode | Detection | Safe behavior | Operator action |
|---|---|---|---|---|
| Postgres | connection timeout, RLS error, migration drift | readiness, smoke, logs | readonly or hold actions | restore connectivity, inspect migrations |
| Telnyx | webhook replay, invalid signature, API 5xx | webhook logs, retry receipts | reject invalid, hold outbound | vendor status, fallback phone |
| Stripe | webhook signature failure, subscription state lag | webhook logs, billing audit event | do not grant entitlement | replay webhook, inspect event id |
| Google | OAuth expired, refresh token revoked | token refresh failure, poller logs | hold sync, request re-auth | reconnect OAuth |
| Anthropic | timeout, rate limit, bad output | aegis budget, classifier failure | queue for human review | reduce load, retry later |
| R2 | put/get failure | storage logs, voice job failure | keep metadata, flag recording missing | verify bucket/key/credentials |
| BetterStack | monitor missing or alert route broken | rehearsal missing receipt | no claim of monitoring | repair monitor/pager |
| Fly | bad deploy or machine restart loop | health/live, fly deploy output | rollback to last good image | run deploy rollback |
| Neon | backup missing or restore failure | quarterly drill | block new live traffic | open vendor support, restore sibling DB |

Every row must have one automated test or one manual rehearsal receipt before
production traffic is accepted.
