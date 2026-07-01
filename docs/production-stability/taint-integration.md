# Taint Integration — Slice 7

End-to-end story: Reeve declares field classifications, Ledger registers
them and exports tool-specific configs, Baton uses those configs to
inject canaries during canary deploys + scan flows for fingerprint
leaks.

## Components

| Component | Role |
|-----------|------|
| **Reeve** (this repo) | Declares schemas in `ledger-schemas/`. Generates fingerprinted canary data via `src/observability/taint/`. |
| **Ledger** (`~/Code/ledger`) | Registers schemas; exports per-tool configs (Pact, Arbiter, Baton, Sentinel). |
| **Baton** (`~/Code/baton`) | Consumes Ledger's Baton-format export. Injects canaries during canary deploys via `CanaryGenerator`. Scans request/response flows via `TaintScanner`. Emits `TaintViolation` when a canary crosses a boundary it shouldn't. |

## What Reeve owns

1. **Field classifications** in `ledger-schemas/tables/*.yaml`. Each
   schema names the table and lists fields with their classification
   tier (PUBLIC / PII / FINANCIAL / AUTH / COMPLIANCE) plus annotations
   (`canary_eligible`, `gdpr_erasable`, etc.). Edit when migrations land.

2. **Reeve-side canary generator** at `src/observability/taint/`.
   Used by:
   - The simulation harness (synthetic test traffic that injects
     fingerprinted PII).
   - Future: opt-in synthetic-traffic injection in staging (production
     deferred — fingerprint emission costs money on Anthropic + the
     value-of-coverage tradeoff is unclear).

3. **Backend declaration** in `ledger-schemas/reeve.yaml`. Names the
   `reeve_main` Postgres backend, declares Reeve as the owner component,
   names the data_access tiers Reeve handles (PUBLIC, PII, FINANCIAL,
   COMPLIANCE — AUTH lives in a separate auth-pool DB).

## What Ledger owns

1. **Backend + schema registry** at `~/Code/ledger/.ledger/registry/`.
   When a schema lands in Reeve's `ledger-schemas/`, copy it to
   `~/Code/ledger/.ledger/registry/reeve_main/<table>.yaml` and run
   `ledger schema validate` to confirm no annotation conflicts.

2. **Per-tool config exporters**:
   - `ledger export --format baton --component reeve > /tmp/reeve-baton.yaml`
     produces the egress-nodes / masked-fields / canary-eligible-fields
     YAML Baton consumes.
   - Other formats (pact, arbiter, sentinel) are exported the same way.

3. **Migration plan validation**. When a Reeve migration lands, run
   `ledger migrate plan reeve <migration.sql>` to compute the gate
   decision (BLOCKED / HUMAN_GATE / AUTO_PROCEED) before applying.

## What Baton owns

1. **TaintRegistry** stores active canary fingerprints with their
   seed_node + creation context.

2. **CanaryGenerator** produces fingerprinted synthetic data shaped
   to each category (email, name, phone, ssn, credit_card). Reeve's
   generator at `src/observability/taint/canary.ts` mirrors Baton's
   format exactly so they're cross-recognizable.

3. **TaintScanner** scans inbound + outbound flows on smart adapters.
   When it sees a fingerprint that didn't originate from the boundary's
   declared seed_node, it emits a `TaintViolation`.

4. **TaintViolation control drain**. Each Baton adapter exposes authenticated
   `GET /taint`; it drains the adapter's in-memory violation buffer. Reeve's
   `HttpBatonTaintClient` captures that response, writes the raw batch and
   each violation into `baton_taint_drains` / `baton_taint_violations`, then
   evaluates `stack.taint_violation_observed` against the local five-minute
   window. Any nonzero count creates a durable Witness page for the
   platform-admin recipients.

## Workflow: adding a new field with classification

1. Migration lands in `db/migrations/<ts>_<name>.sql`.
2. Update `ledger-schemas/tables/<table>.yaml` with the new field's
   classification.
3. Copy `ledger-schemas/tables/<table>.yaml` →
   `~/Code/ledger/.ledger/registry/reeve_main/<table>.yaml`.
4. Run `cd ~/Code/ledger && ledger schema validate` to confirm clean.
5. Run `ledger export --format baton --component reeve` → update
   Baton config with the new masked / canary-eligible fields.
6. Reeve PR mentions both file changes; Ledger changelog entry is the
   audit record.

## Workflow: synthetic-traffic test (staging only, opt-in)

1. Generate fingerprinted test data via Reeve's `CanaryGenerator`.
2. Inject into the relevant inbound channel (email webhook, SMS
   webhook, booking endpoint).
3. Baton's TaintScanner watches the response + downstream flows.
4. If a fingerprint appears in a node it shouldn't (e.g., a different
   tenant's outbound email), TaintViolation fires.
5. Reeve drains and preserves the violation, then pages the platform-admin
   recipient. The operator reviews the Witness decision; either it's a real bug (file PR) or
   a test miscalibration (suppress + adjust scan rule).

## What's NOT in V1

- **No Ledger API integration from Reeve runtime.** Reeve doesn't call
  Ledger at runtime. Schemas are registered manually by an operator.
  A future `make ledger-publish` target can automate the copy.
- **No production-traffic taint scanning.** TaintScanner runs in
  staging via Baton. Production runs the same scan rules but does NOT
  inject canaries (cost + privacy concerns). Real-data scans rely on
  Ledger's classification annotations to know what to mask, not on
  fingerprints.
- **No event-stream subscription.** Reeve uses the current Baton adapter
  control contract (`GET /taint`) instead of a push feed. The endpoint is
  destructive, so `BATON_REEVE_CONTROL_URL` and
  `BATON_REEVE_CONTROL_API_KEY` are required for staging and production.
  The release validator rejects a deployed environment without them.

## Open questions

1. **Where does Reeve's CanaryGenerator differ from Baton's?**
   Currently they share the format but each component has its own
   implementation. If they drift, fingerprints generated by one won't
   be recognized by the other. Long-term: extract Baton's
   CanaryGenerator into a stack-shared library both consume. V1 lives
   with the duplication.

2. **Do Reeve operators need a CLI for fingerprint emission?**
   Probably yes — a `make taint-canary` target that generates a
   fingerprint, registers it with Baton, and prints it. Adding when
   the first staging-rehearsal scenario lands.
