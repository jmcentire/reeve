# Reeve OpenAPI spec

`reeve.yaml` is an **OpenAPI 3.1** description of Reeve's machine-consumable HTTP
surface. It is the contract that [baton](../../../baton) — the circuit-board
substrate — uses to:

1. **Contract-test the live Reeve service** (poll the real endpoints and assert
   the responses match these shapes/status codes), and
2. **Mock Reeve when no live service is attached** — baton's `MockServer`
   (`src/baton/mock.py`, `load_routes` / `generate_instance`) generates stub
   responses from a schema like this one.

It is also the basis for **test mocks and the factory-demo mocks**: anywhere we
need a fake Reeve that behaves like the real one, this spec is the source of
truth for what "the real one" does.

## What it covers

Only the **machine API surface** — endpoints a program (not a human in a
browser) calls:

| Tag | Endpoints | Verified against |
|-----|-----------|------------------|
| `health` | `GET/HEAD /health/live`, `GET/HEAD /health/ready`, `GET/HEAD /health` | `src/web/server.ts` |
| `smoke` | `GET /smoke/{audit-chain-intact,stack-mode-nominal,registries-populated,manifest-quarantine-bounded,contract-violations-bounded,auth-role-grants}` | `src/web/smoke/routes.ts` |
| `version` | `GET /v1/about`, `GET /about` | `src/web/about.ts` |
| `attestations` | `GET /v1/attestations/latest` | `src/web/attestations.ts` |
| `booking` | `GET/POST /book/{slug}`, `GET /book/{slug}/thanks` | `src/web/public/booking.tsx` |
| `profile` | `GET /p/{slug}`, `GET /p/{slug}/llms.txt` | `src/web/public/profile.tsx` |
| `webhooks` | `POST /webhooks/telnyx/{tenantId}/sms`, `.../voice`, `POST /webhooks/stripe-billing`, `POST /webhooks/housecallpro/{tenant_id}` | `src/web/webhooks/*.ts` + adapters |
| `marketing` | `POST /beta-interest` | `src/web/marketing/beta-interest.ts` |
| `demo` | `POST /demo-chat`, `OPTIONS /demo-chat` | `src/web/marketing/demo-chat.ts` |
| `compliance` | `GET /operator/customers/{id}/export`, `POST /operator/customers/{id}/delete` | `src/web/operator/customers.tsx` |
| `admin` | `GET /admin/inject/status`, `POST/DELETE /admin/inject/{kind}` | `src/web/admin/inject.ts` |

### Notes on specific groups

- **Booking, profile, beta-interest** are server-rendered HTML / redirect flows
  (no JS). Their response bodies are `text/html` or `text/plain` (llms.txt) and
  are described minimally — the load-bearing contract there is the **path,
  method, form fields, and status codes** (200/303/404/422/429/500/503), not a
  JSON body.
- **Webhook signature headers are real, not inferred** — pulled from the
  adapters:
  - Telnyx: `telnyx-signature-ed25519` + `telnyx-timestamp` (Ed25519 over
    `{timestamp}|{raw_body}`) — `src/adapters/telephony/telnyx.ts`.
  - Stripe: `stripe-signature` — `src/web/webhooks/stripe-billing.ts`.
  - Housecall Pro: `x-housecall-signature: sha256=<hex>` (HMAC-SHA256) —
    `src/adapters/fsm/housecallpro.ts`.
- **`compliance`** requires an authenticated operator **session cookie** with the
  `owner` role — it is not a public API. `export` returns JSON; `delete` returns
  an HTML (HTMX) fragment.
- **`admin` (inject harness)** is only mounted when `ADMIN_INJECT_TOKEN` is set
  **and** `NODE_ENV != production`. It **never exists on the production
  servers** and is bearer-gated. It is included for staging contract-testing;
  contract runners targeting production should skip the `admin` tag.

## What it intentionally excludes

- **The operator console** — the whole authenticated operator UI (dashboard,
  review queue, roles, tickets, settings, team, integrations, chat, analyst,
  onboarding, factory intake, super-admin `/admin/tenants/*`, auth/login,
  SaaS signup/onboarding, OAuth callbacks, Stripe Connect onboarding). These are
  **server-rendered HTML + HTMX**, not a JSON API, so they are not part of the
  machine contract. The one operator-authenticated surface included here is the
  compliance gateway, because export produces a machine-consumable JSON SAR
  document.
- `/assets/*` static files.

## Servers

- `https://reeve.fly.dev` — Fly.io app host.
- `https://app.reeve.tools` — operator/app hostname.

## Keeping it in sync

This spec is **hand-maintained against the route modules** — there is no
generator. When you add, remove, or change a machine endpoint, update
`reeve.yaml` in the same change. The route mounts are enumerated in
`src/web/server.ts` (the `app.route(...)` calls in `buildApp`); each group's
exact paths/methods/bodies/status codes live in the module referenced in the
table above.

The `version` in `info` tracks `package.json` (`getReeveVersion()` /
`src/config/version.ts`). Bump it when the package version bumps.

## Validate

```sh
# Full recommended ruleset (spec validity + Redocly style opinions)
npx --yes @redocly/cli lint docs/openapi/reeve.yaml

# Spec-conformance only (structural OpenAPI 3.1 validity)
npx --yes @redocly/cli lint --extends minimal docs/openapi/reeve.yaml
```

The spec is **valid OpenAPI 3.1** (0 errors). Remaining lint output is
stylistic **warnings** only:

- `info-license` — the repo is private/unlicensed, so `info.license` is
  deliberately omitted.
- `operation-2xx-response` / `operation-4xx-response` — Redocly prefers every
  operation to have both a 2xx and a 4xx. Several endpoints legitimately don't
  (e.g. webhooks that only ever 2xx/4xx by vendor contract, the redirect-only
  `POST /beta-interest`, the `OPTIONS` preflight). These are accurate to the
  real behavior; the warnings are safe to ignore.
