#!/usr/bin/env bash
# Thin wrapper around dbmate. Reads DATABASE_URL from env.

set -euo pipefail

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set. Run 'direnv allow' or 'source .envrc'." >&2
  exit 1
fi

cmd="${1:-up}"
shift || true

case "$cmd" in
  up)
    dbmate up
    ;;
  rollback|down)
    dbmate rollback
    ;;
  status)
    dbmate status
    ;;
  new)
    if [ -z "${1:-}" ]; then
      echo "Usage: migrate.sh new <descriptive_name>" >&2
      exit 1
    fi
    dbmate new "$1"
    ;;
  *)
    dbmate "$cmd" "$@"
    ;;
esac
