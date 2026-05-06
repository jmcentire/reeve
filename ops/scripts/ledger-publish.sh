#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
usage: ops/scripts/ledger-publish.sh [--dry-run]

Publishes Reeve's canonical ledger-schemas/ into Ledger's durable local
registry and writes Baton's derived Reeve egress config.

Environment:
  LEDGER_DIR   Ledger checkout path (default: ../ledger)
  BATON_DIR    Baton checkout path  (default: ../baton)
USAGE
}

dry_run=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
src_dir="$repo_root/ledger-schemas"
ledger_dir="${LEDGER_DIR:-$(cd "$repo_root/../ledger" && pwd)}"
baton_dir="${BATON_DIR:-$(cd "$repo_root/../baton" && pwd)}"
registry_root="$ledger_dir/.ledger/registry"
registry_backend="$registry_root/reeve_main"
registry_backend_file="$registry_root/reeve_main.yaml"
baton_out="$baton_dir/configs/reeve-egress.yaml"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
generated_baton="$tmp_dir/reeve-egress.yaml"

if [[ ! -d "$ledger_dir" ]]; then
  echo "Ledger checkout not found: $ledger_dir" >&2
  echo "Set LEDGER_DIR to the Ledger repo path." >&2
  exit 2
fi
if [[ ! -d "$baton_dir" ]]; then
  echo "Baton checkout not found: $baton_dir" >&2
  echo "Set BATON_DIR to the Baton repo path." >&2
  exit 2
fi

python3 - "$src_dir" "$generated_baton" <<'PY'
from __future__ import annotations

import sys
from pathlib import Path

import yaml

src = Path(sys.argv[1])
out = Path(sys.argv[2])

backend_path = src / "reeve.yaml"
tables_dir = src / "tables"
errors: list[str] = []

if not backend_path.is_file():
    errors.append(f"missing backend declaration: {backend_path}")
if not tables_dir.is_dir():
    errors.append(f"missing tables directory: {tables_dir}")

backend = {}
if backend_path.is_file():
    backend = yaml.safe_load(backend_path.read_text()) or {}
    for key in ("backend_id", "type", "owner_component"):
        if not backend.get(key):
            errors.append(f"reeve.yaml missing required field: {key}")

backend_id = backend.get("backend_id", "reeve_main")
owner = backend.get("owner_component", "reeve")
conflict_pairs = (
    frozenset(("immutable", "gdpr_erasable")),
    frozenset(("audit_field", "gdpr_erasable")),
    frozenset(("soft_delete_marker", "immutable")),
)
sensitive = {"PII", "FINANCIAL", "AUTH", "COMPLIANCE"}
egress_nodes = []

seen_tables: set[str] = set()
table_paths = sorted(tables_dir.glob("*.yaml")) if tables_dir.is_dir() else []
for table_path in table_paths:
    data = yaml.safe_load(table_path.read_text()) or {}
    table = data.get("table")
    if not table:
        errors.append(f"{table_path}: missing table")
        table = table_path.stem
    if data.get("backend_id") != backend_id:
        errors.append(
            f"{table_path}: backend_id {data.get('backend_id')!r} does not match {backend_id!r}"
        )
    if table in seen_tables:
        errors.append(f"{table_path}: duplicate table {table!r}")
    seen_tables.add(str(table))
    if table != table_path.stem:
        errors.append(f"{table_path}: table {table!r} must match file stem {table_path.stem!r}")

    fields = data.get("fields")
    if not isinstance(fields, list) or not fields:
        errors.append(f"{table_path}: fields must be a non-empty list")
        continue

    field_names: set[str] = set()
    masked_fields: list[str] = []
    canary_fields: list[str] = []
    for idx, field in enumerate(fields):
        if not isinstance(field, dict):
            errors.append(f"{table_path}: field {idx} must be a mapping")
            continue
        name = field.get("name")
        if not name:
            errors.append(f"{table_path}: field {idx} missing name")
            continue
        if name in field_names:
            errors.append(f"{table_path}: duplicate field {name!r}")
        field_names.add(str(name))

        annotations = field.get("annotations") or []
        if not isinstance(annotations, list):
            errors.append(f"{table_path}: field {name} annotations must be a list")
            annotations = []
        ann = {str(a) for a in annotations}
        for pair in conflict_pairs:
            if pair.issubset(ann):
                errors.append(f"{table_path}: field {name} has conflicting annotations {sorted(pair)}")
        if "encrypted_at_rest" in ann and "not_null" not in ann:
            errors.append(f"{table_path}: field {name} encrypted_at_rest requires not_null")

        classification = field.get("classification", "PUBLIC")
        field_ref = f"{table}.{name}"
        if classification in sensitive or {"tokenized", "encrypted_at_rest"} & ann:
            masked_fields.append(field_ref)
        if "canary_eligible" in ann:
            if field.get("type") not in {"text", "varchar", "varchar(255)", "string"}:
                errors.append(f"{table_path}: field {name} canary_eligible must be text/string")
            else:
                canary_fields.append(field_ref)

    egress_nodes.append(
        {
            "id": f"{backend_id}.{table}",
            "owner": owner,
            "mock_generator": "ledger",
            "masked_fields": sorted(masked_fields),
            "canary_eligible_fields": sorted(canary_fields),
        }
    )

if not seen_tables:
    errors.append(f"no table schemas found under {tables_dir}")

if errors:
    for error in errors:
        print(f"ledger-publish validation error: {error}", file=sys.stderr)
    raise SystemExit(1)

doc = {
    "component": owner,
    "backend_id": backend_id,
    "format": "baton",
    "egress_nodes": sorted(egress_nodes, key=lambda node: node["id"]),
}
out.write_text(yaml.safe_dump(doc, sort_keys=False))
print(f"validated {len(seen_tables)} Reeve ledger table schema(s)")
PY

if [[ "$dry_run" == "1" ]]; then
  status=0
  if [[ ! -f "$registry_backend_file" ]]; then
    echo "dry-run: missing $registry_backend_file" >&2
    status=1
  elif ! cmp -s "$src_dir/reeve.yaml" "$registry_backend_file"; then
    echo "dry-run: $registry_backend_file differs from ledger-schemas/reeve.yaml" >&2
    status=1
  fi

  for src_file in "$src_dir"/tables/*.yaml; do
    dst_file="$registry_backend/$(basename "$src_file")"
    if [[ ! -f "$dst_file" ]]; then
      echo "dry-run: missing $dst_file" >&2
      status=1
    elif ! cmp -s "$src_file" "$dst_file"; then
      echo "dry-run: $dst_file differs from $src_file" >&2
      status=1
    fi
  done

  if [[ ! -f "$baton_out" ]]; then
    echo "dry-run: missing $baton_out" >&2
    status=1
  elif ! cmp -s "$generated_baton" "$baton_out"; then
    echo "dry-run: $baton_out differs from generated Reeve egress config" >&2
    status=1
  fi

  if [[ "$status" == "0" ]]; then
    echo "dry-run: Ledger registry and Baton egress config are current"
  fi
  exit "$status"
fi

mkdir -p "$registry_root" "$(dirname "$baton_out")"
lock_dir="$registry_root/.reeve_publish.lock"
if ! mkdir "$lock_dir" 2>/dev/null; then
  echo "another ledger-publish is running (lock: $lock_dir)" >&2
  exit 1
fi
trap 'rm -rf "$tmp_dir" "$lock_dir"' EXIT

stage_backend="$(mktemp -d "$registry_root/.reeve_main.stage.XXXXXX")"
stage_backend_file="$(mktemp "$registry_root/.reeve_main.XXXXXX.yaml")"
stage_baton="$(mktemp "$(dirname "$baton_out")/.reeve-egress.XXXXXX.yaml")"

cp "$src_dir/reeve.yaml" "$stage_backend_file"
cp "$src_dir"/tables/*.yaml "$stage_backend"/
cp "$generated_baton" "$stage_baton"

mv "$stage_backend_file" "$registry_backend_file"
rm -rf "$registry_backend"
mv "$stage_backend" "$registry_backend"
mv "$stage_baton" "$baton_out"

echo "published Reeve schemas to $registry_backend"
echo "wrote Baton egress config to $baton_out"
