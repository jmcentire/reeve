#!/usr/bin/env bash
# Wait until the dev Postgres container is accepting connections.

set -euo pipefail

max_attempts=30
attempt=0

until docker compose exec -T postgres pg_isready -U reeve -d reeve >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge "$max_attempts" ]; then
    echo "Postgres did not become ready in $max_attempts seconds." >&2
    exit 1
  fi
  sleep 1
done

echo "Postgres is ready."
