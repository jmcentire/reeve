#!/usr/bin/env bash
# stack-status — operational ping of the Exemplar stack from Reeve's POV.
#
# Hits each component's health endpoint, prints status. Useful for
# pre-deploy sanity checks and on-call investigations.
#
# Usage:
#   make stack-status                  # localhost defaults
#   STACK_ENV=staging make stack-status # staging Fly URLs
#   STACK_ENV=prod make stack-status    # prod Fly URLs
#
# Exit codes:
#   0 — all stack components reachable + reporting healthy
#   1 — at least one degraded
#   2 — at least one unreachable

set -uo pipefail

env="${STACK_ENV:-local}"
fail=0

# Per-env URL map. Add new components as they ship.
declare -A urls
case "$env" in
  local)
    urls[reeve]="http://localhost:3000/health/ready"
    urls[reeve-smoke-mode]="http://localhost:3000/smoke/stack-mode-nominal"
    urls[reeve-smoke-registries]="http://localhost:3000/smoke/registries-populated"
    urls[reeve-smoke-manifest]="http://localhost:3000/smoke/manifest-quarantine-bounded"
    urls[reeve-smoke-violations]="http://localhost:3000/smoke/contract-violations-bounded"
    # Other stack components TBD; left as placeholders for future
    # registration once each exposes a /v1/health.
    urls[baton]="http://localhost:7700/v1/health"
    urls[ledger]="http://localhost:7701/v1/health"
    urls[apprentice]="http://localhost:7710/v1/health"
    ;;
  staging)
    urls[reeve]="https://reeve-staging.fly.dev/health/ready"
    urls[reeve-smoke-mode]="https://reeve-staging.fly.dev/smoke/stack-mode-nominal"
    urls[reeve-smoke-registries]="https://reeve-staging.fly.dev/smoke/registries-populated"
    urls[reeve-smoke-manifest]="https://reeve-staging.fly.dev/smoke/manifest-quarantine-bounded"
    urls[reeve-smoke-violations]="https://reeve-staging.fly.dev/smoke/contract-violations-bounded"
    ;;
  prod)
    urls[reeve]="https://reeve.fly.dev/health/ready"
    urls[reeve-smoke-mode]="https://reeve.fly.dev/smoke/stack-mode-nominal"
    urls[reeve-smoke-registries]="https://reeve.fly.dev/smoke/registries-populated"
    urls[reeve-smoke-manifest]="https://reeve.fly.dev/smoke/manifest-quarantine-bounded"
    urls[reeve-smoke-violations]="https://reeve.fly.dev/smoke/contract-violations-bounded"
    ;;
  *)
    echo "stack-status: unknown STACK_ENV=$env. Try local, staging, prod." >&2
    exit 2
    ;;
esac

echo "stack-status (env=$env)"
echo "─────────────────────────────────────────"
printf "%-32s %-12s %s\n" "component" "status" "url"
echo "─────────────────────────────────────────"

for name in "${!urls[@]}"; do
  url="${urls[$name]}"
  status=$(curl -m 5 -s -o /tmp/stack-status-body -w "%{http_code}" "$url" 2>/dev/null)
  case "$status" in
    200)
      printf "%-32s ✅ ok       %s\n" "$name" "$url"
      ;;
    503)
      printf "%-32s ⚠️  degraded %s\n" "$name" "$url"
      [ $fail -lt 1 ] && fail=1
      ;;
    000|"")
      printf "%-32s 🔴 down     %s\n" "$name" "$url"
      fail=2
      ;;
    *)
      printf "%-32s ❓ %s     %s\n" "$name" "$status" "$url"
      [ $fail -lt 1 ] && fail=1
      ;;
  esac
done
echo "─────────────────────────────────────────"

case "$fail" in
  0) echo "all components healthy" ;;
  1) echo "at least one degraded" ;;
  2) echo "at least one unreachable" ;;
esac

rm -f /tmp/stack-status-body
exit $fail
