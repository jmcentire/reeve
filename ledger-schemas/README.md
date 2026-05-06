# Reeve Ledger schemas

These YAML files describe Reeve's per-table data classifications for
consumption by Ledger (~/Code/ledger). Ledger registers the schemas,
exports per-tool configs, and feeds Baton's TaintScanner the
classifications it needs to enforce field-level data boundaries.

## Files

- `reeve.yaml` — Reeve's backend declaration (Postgres backend id,
  owner component, data_access tier list)
- `tables/<table>.yaml` — per-table field classifications

## Workflow (manual today, automatable later)

1. Edit a schema file in this directory.
2. Copy it into `~/Code/ledger/.ledger/registry/reeve/`.
3. Run `cd ~/Code/ledger && ledger schema validate` to confirm there
   are no annotation conflicts.
4. Run `ledger export --format baton --component reeve > /tmp/reeve-baton.yaml`
   and merge into Baton's config.

The duplication will eventually be automated via a `make ledger-publish`
target that POSTs to Ledger's API; for now it's manual.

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
