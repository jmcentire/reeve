# Apprentice service for reeve — deployment & runbook

The apprentice service is reeve's per-skill phase-state and
correlation-tracking backend (~/Code/apprentice). It runs as a
separate process; reeve hits it over internal Fly DNS at
`apprentice-reeve.flycast:8088`.

## Files in this directory

- `skill-package.yaml` — reeve's domain vocabulary (action classes,
  inputs, outputs, outcomes, constraints, event mappings). Apprentice
  reads this on startup and registers each skill in its task registry.
- `apprentice.yaml` — apprentice runtime config (frontier model,
  per-task prompt templates + thresholds, budget caps, finetuning,
  audit, training-data store, PII protection, feedback). Schema:
  `~/Code/apprentice/src/apprentice/config_loader.py` →
  `ApprenticeConfig`. References skill-package.yaml.
  **Note:** auth mode, host, port, and TLS settings are runtime CLI
  flags (set in `Dockerfile` CMD), not config-file fields.
- `fly.toml` — Fly.io app definition for `apprentice-reeve`. Volume
  for state persistence, internal-only HTTP, no public surface.

## First-time deployment

Pre-requisite: ~/Code/apprentice on main with the `Generalize skill
packages and harden safety gates` commit (4d1d5a5).

```bash
# 1. Create the Fly app + volume + secrets
flyctl apps create apprentice-reeve
flyctl volumes create apprentice_data --region sjc --size 10 -a apprentice-reeve

# Generate a shared HMAC secret (32 bytes, base64). Set on apprentice AND on reeve.
APPRENTICE_KEY=$(openssl rand -base64 32)
flyctl secrets set -a apprentice-reeve APPRENTICE_REEVE_API_KEY="$APPRENTICE_KEY"
flyctl secrets set -a reeve APPRENTICE_REEVE_API_KEY="$APPRENTICE_KEY"
flyctl secrets set -a reeve APPRENTICE_REEVE_BASE_URL="http://apprentice-reeve.flycast:8088"

# Anthropic key for apprentice's frontier-model routing.
flyctl secrets set -a apprentice-reeve APPRENTICE_REEVE_ANTHROPIC_KEY="$JMC_ANTHROPIC_API_KEY"

# 2. Deploy from the apprentice repo, using reeve's config files.
cd ~/Code/apprentice
flyctl deploy \
  --config /Users/jmcentire/Code/reeve/apprentice.conf.d/fly.toml \
  --remote-only

# 3. Verify the service is up.
flyctl ssh console -a apprentice-reeve -C 'curl -s http://localhost:8088/health'
flyctl ssh console -a apprentice-reeve -C 'curl -s http://localhost:8088/v1/skills | jq'

# 4. Verify reeve can reach it.
flyctl ssh console -a reeve -C 'curl -s http://apprentice-reeve.flycast:8088/health'
```

## Routine operations

### Updating the skill package

When reeve adds a new action class or changes a skill's
input/output/outcome shape, edit `skill-package.yaml` here and
redeploy. Apprentice reloads on startup; phase state for unchanged
skills is preserved (apprentice keys state by `task_name`).

```bash
cd ~/Code/apprentice
flyctl deploy \
  --config /Users/jmcentire/Code/reeve/apprentice.conf.d/fly.toml \
  --remote-only
```

### Querying skill status

```bash
flyctl ssh console -a apprentice-reeve -C \
  'curl -s -H "Authorization: Bearer $APPRENTICE_REEVE_API_KEY" http://localhost:8088/v1/status | jq'
```

Returns each `task_name` currently tracked, with phase + confidence +
budget remaining.

**Per-tenant tracking caveat (v0.5):** reeve sends task names of the
shape `${tenantId}:${skillName}` (see `src/apprentice/types.ts` →
`skillNameFor`). Apprentice's confidence engine requires task IDs to
be pre-registered in `apprentice.yaml`, so per-tenant names hit the
warn-and-continue path. Feedback is still recorded in reeve's own
audit log (events table); apprentice's per-tenant confidence trail is
degraded-gracefully. For closed beta with a single tenant, this is
acceptable. When a 2nd tenant lands, either (a) reeve strips the
prefix at the client boundary, or (b) apprentice gains pattern-based
task registration. Tracked in kindex as a v0.5 follow-up.

### Phase rollback for a single skill

If apprentice has prematurely promoted a skill to a higher phase
(rare; correlation regression should auto-fallback) operators can
manually demote:

```bash
# TODO when apprentice exposes a /v1/admin/regress-phase endpoint;
# until then, ssh into apprentice and edit the on-volume state file
# directly. Track in apprentice repo as a follow-up.
```

### State backup

Apprentice's volume holds the labeled-corpus + per-skill phase state.
Backup cadence: daily snapshot via Fly's volume snapshot feature.

```bash
flyctl volumes snapshots create <volume-id> -a apprentice-reeve
```

### Monitoring + alerts

Apprentice emits structured JSON to stdout; Fly aggregates. Pager
events worth alerting on:

- `/health` returns non-2xx for >5 minutes → apprentice down,
  reeve hypervisor falls back to Phase 1 for every action
  (queue-everything-for-review). Not catastrophic but operator
  burden goes up; should page within 30 minutes during business hours.
- Per-skill correlation drops below the regression threshold for a
  rolling window → apprentice auto-demotes. Reeve's morning summary
  surfaces this; an additional pagerduty alert is appropriate when
  >3 skills regress in a 24h window.
- Frontier-API quota exhausted → apprentice surfaces 503 on `/v1/run`
  to force callers (reeve receptionist) to fall back to direct
  Anthropic. Page if sustained >15 minutes.

## Failure modes

| Failure | Reeve behavior | Operator impact |
|---|---|---|
| apprentice unreachable | hypervisor `getCurrentPhase()` catches the typed error and returns Phase 1 — every action queues | review-queue burden goes up; no data loss |
| feedback emission fails | `emitDecisionFeedback()` is fire-and-forget; warn-level log; no operator-facing impact | apprentice's correlation metric stalls until reachable |
| skill-package.yaml has a syntax error | apprentice refuses to start; Fly health check fails; previous version stays running | none if rollback succeeds |
| volume corruption | apprentice loses phase state; cold-start back to phase_0 for every skill | every action queues until phase progression rebuilds; ~50 decisions per skill to recover |

## Cross-references

- `~/Code/apprentice/examples/skill-package.yaml` — canonical example
- `src/hypervisor/phase.ts` — reeve's apprentice-phase consumer
- `src/apprentice/client.ts` — reeve's HTTP client
- `src/apprentice/feedback.ts` — operator-decision → apprentice feedback bridge
- `docs/operations-runbook-skeleton.md` — high-level operations runbook this slot fits into
