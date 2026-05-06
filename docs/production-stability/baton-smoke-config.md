# Baton Smoke Config — Slice 8

Baton's adapter polls Reeve's `/smoke/*` endpoints to verify the deployed
code can do its job. Distinct from `/health/live` (process up) and
`/health/ready` (DB reachable) — smoke is "the running code is doing
its job correctly."

## Endpoints (Reeve-side, slice 8)

| Endpoint | Check | 503 means |
|----------|-------|-----------|
| `GET /smoke/audit-chain-intact` | events table schema sanity (RLS-safe) | Migration didn't run; rolled back partial |
| `GET /smoke/stack-mode-nominal` | system_mode is fresh + non-emergency | Slice-0.5 aggregator stale, OR cluster in manual-only / emergency-readonly |
| `GET /smoke/registries-populated` | Slice-5 thresholds and slice-6 alarms have entries | Misconfiguration — registries not initialized at startup |
| `GET /smoke/manifest-quarantine-bounded` | < 10 rows quarantined in operation_manifest | Recovery broken; manual triage needed |
| `GET /smoke/contract-violations-bounded` | < 50 covenant violations per hour | Egress contracts firing too often; aggregate signal |

Each endpoint returns:
```json
{
  "status": "ok" | "degraded",
  "check": "audit-chain-intact",
  "detail": { /* check-specific */ }
}
```

with HTTP 200 on `ok` and HTTP 503 on `degraded`.

## Baton-side configuration

Add to `~/Code/baton/baton.yaml` (or whichever production config Baton's
adapter reads):

```yaml
adapters:
  - id: reeve-prod
    type: smart-reverse-proxy
    upstream: https://reeve.fly.dev
    health_checks:
      - path: /health/live
        interval_sec: 30
        # liveness — restart on failure
        on_failure: restart
      - path: /health/ready
        interval_sec: 30
        # readiness — drain on failure
        on_failure: drain
      # Slice 8 smoke endpoints. Each polls every 60s; on failure,
      # mark this instance degraded for canary decisions but DON'T
      # restart (the code is fine, the data state is degraded).
      - path: /smoke/audit-chain-intact
        interval_sec: 60
        on_failure: mark-degraded
      - path: /smoke/stack-mode-nominal
        interval_sec: 60
        on_failure: mark-degraded
      - path: /smoke/registries-populated
        interval_sec: 300
        on_failure: alert
```

The exact YAML keys may differ from Baton's actual config schema —
check `~/Code/baton/src/baton/config.py` for the canonical shape. The
intent above is the contract Reeve owes Baton:
- Smoke endpoints are stable URIs returning JSON with `status` field.
- 200/503 distinction is the safety signal.
- Polling rate is Baton's call; the endpoints are cheap (one query each).

## How to add a smoke check

1. Add the handler in `src/web/smoke/routes.ts`. Pattern: read state
   cheaply, return `SmokeBody` JSON, 200 ok / 503 degraded.
2. Update this doc's table.
3. Update `baton.yaml` (or equivalent) on the Baton side to poll the
   new path.

Smoke checks should be CHEAP. If a check requires more than ~100ms or
makes more than two pg queries, consider whether it belongs as an alarm
(slice 6) instead — alarms run on a longer cadence and can afford more
work.

## Why no LLM-touching smoke check

A naive smoke check would call out to Anthropic to verify the LLM path.
Don't. Reasons:
1. LLM calls cost money — a smoke poll every 60s would spend ~$50/day
   for no information that aegis isn't already collecting.
2. Anthropic outages are transient and Reeve's degraded-mode handling
   already routes around them via slice 0.5 + slice 2.
3. The slice-5 canary threshold for `reeve.agents.receptionist.send_email_reply`
   already gates LLM-touching deploys.

If you genuinely need an LLM-touching smoke check, gate it behind a
`SMOKE_PROD_LLM=1` env var that's only set in staging. Don't enable it
in production polling.
