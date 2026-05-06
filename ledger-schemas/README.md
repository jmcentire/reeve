# Reeve Ledger schemas

These YAML files describe Reeve's per-table data classifications for
consumption by Ledger (~/Code/ledger). Ledger registers the schemas,
exports per-tool configs, and feeds Baton's TaintScanner the
classifications it needs to enforce field-level data boundaries.

## Files

- `reeve.yaml` — Reeve's backend declaration (Postgres backend id,
  owner component, data_access tier list)
- `tables/<table>.yaml` — per-table field classifications

## Workflow

This is a local development synchronization path for the current
multi-repo checkout. Override `LEDGER_DIR` or `BATON_DIR` if those repos
are not siblings of Reeve.

1. Edit a schema file in this directory.
2. Run `make ledger-publish-dry-run` to validate the current YAML and
   confirm Ledger + Baton generated files are already current.
3. Run `make ledger-publish` to publish:
   - `reeve.yaml` to `~/Code/ledger/.ledger/registry/reeve_main.yaml`
   - table YAML to `~/Code/ledger/.ledger/registry/reeve_main/`
   - Baton's derived egress config to `~/Code/baton/configs/reeve-egress.yaml`
4. `make pre-deploy` includes `ledger-publish-dry-run`, so a deploy gate
   fails if this directory differs from Ledger's registry or Baton's
   generated config.

The publish path writes to Ledger's durable local registry rather than
POSTing to Ledger's current HTTP API. That API is in-memory today; the
registry is the persistence boundary.

## Failure Modes

- `ledger-publish validation error: ...` — fix the source YAML in this
  directory; nothing is written.
- `dry-run: ... differs ...` — run `make ledger-publish` if the diff is
  intentional, then rerun the dry-run.
- `Ledger checkout not found` or `Baton checkout not found` — set
  `LEDGER_DIR=/path/to/ledger` or `BATON_DIR=/path/to/baton`.
- `another ledger-publish is running` — wait for the other publish to
  finish; the script uses a local lock around registry writes.

## Why these files live in Reeve, not Ledger

Reeve's schemas evolve with Reeve's migrations. Keeping the canonical
source here means a migration PR can update both the SQL and the
classification declaration in one diff. The Ledger registry then
ingests them as a synchronization step.

## Classification tiers (per Ledger's design.md)

- `PUBLIC` — emittable anywhere
- `PII` — personally identifiable; mask in non-tenant-egress logs
- `FINANCIAL` — money-touching; tighter masking + audit
- `AUTH` — credentials, session secrets; never log; never egress
- `COMPLIANCE` — HIPAA / TCPA / GDPR-relevant; tenant-scoped enforcement

## Annotations referenced

- `audit_field` — never modifiable by the application after write
- `immutable` — same as audit_field but for non-event tables
- `tokenized` — value is a token, never raw plaintext
- `gdpr_erasable` — must support deletion under SAR
- `canary_eligible` — Baton may inject taint canaries here in test
  flows
- `tenant_scoped` — RLS enforcement target (informational)
