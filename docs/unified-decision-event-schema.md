# Unified Decision-Event Schema

**Status:** load-bearing. Defines how Reeve's events table is the
SINGLE source of truth that every stack component (Chronicler,
Arbiter, Tessera, Vigil, Witness, Baton, Sentinel) reads from or
attests to. No component invents its own decision-event model.

**Why this matters** (per simulacrum, the corrected version):
> "If Chronicler logs decisions in one schema, Tessera attests in
> another, Arbiter gates in a third, you've built six things that
> will never converge. If they share a unified decision-event schema
> with typed stages (proposed → gated → executed → attested →
> monitored), you've built one thing with six facets."

## The Lifecycle

Every action that flows through Reeve passes through a sequence of
stages, each emitting a row to the `events` table:

```
proposed → gated → executed → attested → monitored
   ↓          ↓        ↓          ↓          ↓
agent      hyper-   outbound   tessera     vigil
emits     visor    shipper     attests   correlates
gate     decides    sends      offline    findings
```

Reeve's `events.event_type` taxonomy encodes the stage. Every event
is keyed to a single action via `correlation_id` (the action_id), so
the lifecycle is reconstructable by joining `WHERE correlation_id = X`.

### Stage 1: `proposed`

An agent (receptionist, operator, business-analyst, scheduler,
logistics, pricing-bootstrap) proposes an action. Stage emits when
the agent's tool-use response includes a tool call that Reeve
interprets as an action proposal.

- `event_type`: `action_proposed` (and per-action variants like
  `reply_proposed`, `booking_proposed`, etc.)
- `actor`: agent role (`receptionist`, `operator`, …)
- `payload`: the proposed action inputs (action_type, body, recipient)
- emitted from: `src/persistence/actions.ts:createPendingAction`

### Stage 2: `gated`

The hypervisor classifies the proposal (review_class), applies
policy rules (signet), assigns a disposition. Stage emits when the
hypervisor commits a decision.

- `event_type`: `action_decided`
- `actor`: `hypervisor`
- `payload`: `{ disposition, review_class, rationale, policy_decisions }`
- emitted from: `src/persistence/actions.ts:setActionDisposition`

For human-in-the-loop actions (disposition='pending'), the gate is
NOT closed yet. Witness opens a separate decision; that decision's
resolution emits a Stage-2 follow-up event.

- `event_type`: `action_human_decided`
- `actor`: operator id (Reeve operator who approved/rejected via Witness)
- `payload`: `{ approval, rationale, witness_decision_id }`
- emitted from: witness webhook → `src/jobs/witness-callback.ts`

### Stage 3: `executed`

The outbound shipper carries an approved action to its vendor
(Telnyx, Resend, Stripe, etc.). Stage emits on send success or
failure.

- `event_type`: `action_shipped` | `action_failed`
- `actor`: `outbound-shipper`
- `payload`: `{ external_send_id, status, vendor_response, error? }`
- emitted from: `src/jobs/outbound-action.ts`

### Stage 4: `attested`

Tessera signs the event row's hash chain offline. Reeve already
maintains `prev_hash`/`this_hash` per row; the attestation is an
Ed25519 signature over (id, prev_hash, this_hash, payload_hash) per
batch.

- `event_type`: `tessera_attested`
- `actor`: `tessera-exporter`
- `payload`: `{ batch_id, signature, signer_key_id, batch_size, root_hash }`
- emitted from: `src/jobs/ship-to-tessera.ts` (cron, R2-backed)

When canonical Tessera is deployed as a service, the exporter switches
from R2 export to live POST. The event row stays the same; only the
payload's `signature_target` changes.

### Stage 5: `monitored`

Vigil computes anomaly findings against the events stream and
trace_samples. When an anomaly fires, vigil writes to its anomalies
table and (optionally) emits a webhook back to Reeve which writes a
Stage-5 event.

- `event_type`: `vigil_anomaly_detected`
- `actor`: `vigil`
- `payload`: `{ vigil_anomaly_id, pattern_id, baseline_value, observed_value, multiplier }`
- emitted from: `src/web/webhooks/vigil.ts` (when vigil POSTs)

Reeve's operator dashboard renders Stage-5 events directly via
`src/observability/vigil/client.ts` (HTTP query against vigil's
/v1/anomalies — already live).

## How each component plugs in

| Component   | Reads | Writes | Stage |
|-------------|-------|--------|-------|
| Chronicler  | events (via cron POST /events) | none | all |
| Tessera     | events.{prev_hash,this_hash,payload} | events (`tessera_attested`) | 4 |
| Vigil       | events + trace_samples | events (`vigil_anomaly_detected`) | 5 |
| Witness     | none directly | events (`action_human_decided`) | 2 |
| Baton       | events (egress filter) | none | all |
| Sentinel    | structured logs (PACT keyed) | none | all |
| Arbiter     | pact.yaml + access spans | none | all |

## What this is NOT

This schema is the LOG, not the state. The `actions` table holds
the action's current state (disposition, payload, payload_final,
shipped_at, external_send_id). The `events` table is append-only
and lives forever.

When you want to know "what is the action's current state?" you read
`actions`. When you want to know "what happened to this action and in
what order?" you read `events`.

## Migration path

Reeve's events table already has stages 1-3 (`action_proposed`,
`action_decided`, `action_shipped`/`action_failed`). Stages 4-5 are
forward-looking event types that get emitted as their producers wire
up:

- Stage 4 (`tessera_attested`): emits when the tessera-exporter cron
  starts running (Phase 2E).
- Stage 5 (`vigil_anomaly_detected`): emits when vigil's webhook back
  to Reeve is wired (Phase 2F; needs vigil deployment + a Reeve
  webhook endpoint).
- `action_human_decided`: emits when witness wiring lands (Phase 2E).

The schema does NOT require a new migration to add columns. Every
stage uses the existing `(event_id, tenant_id, event_type, actor,
correlation_id, payload, occurred_at, prev_hash, this_hash)` shape.
The only fan-out is more `event_type` values, which is open by design.

## Invariants

1. Every row is immutable. The application role has no UPDATE/DELETE
   on `events`. Verified by integration test.
2. Every row has `correlation_id = action_id` for action-flow events.
   Cross-action events (incident reports, configuration changes) use
   different correlation_id semantics.
3. Hash-chain continuity: `events.this_hash = sha256(events.prev_hash
   || canonical_json(payload) || event_type || occurred_at)`.
   Verified by integration test + slice-6 alarm.
4. Tenant isolation: `events.tenant_id` is RLS-scoped. No cross-
   tenant reads from application code.
5. Schema version: when a new event_type's payload shape changes
   non-backward-compatibly, bump `payload.schema_version`. Old
   readers (chronicler-side correlations, vigil-side ingestion)
   read schema_version BEFORE parsing.

## Why we didn't separate tables per stack component

Considered:
- separate `attestations` table FK to events.id for Tessera
- separate `vigil_findings` table FK to events.id
- separate `witness_decisions` table

Rejected because:
- The FK direction is wrong: every consumer would need to JOIN
  events with N stack-component tables to see the lifecycle.
- The append-only invariant of events is exactly what Tessera and
  Sentinel need. Adding a separate table per consumer means each
  consumer enforces its own append-only constraint or doesn't,
  diluting the guarantee.
- The "one thing with six facets" property breaks: each consumer
  invents its own ordering, retention, classification.

Per stack-component metadata that doesn't fit in events.payload
(e.g., Tessera's signing key history, Vigil's baseline snapshots)
DOES live in component-specific tables, but those are bookkeeping,
not the decision log.
