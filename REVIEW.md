# Reeve — Automated Review Prompts

Used by `/code-review` and similar tools. Tailored to reeve's invariants.

## Always Check

- **Tenant isolation**: every new business-table query goes through `withTenant(...)`. Every new business table has `tenant_id` and an RLS policy. Cross-tenant queries fail loudly.
- **No vendor SDK imports in `src/domain/` or `src/agents/`**. Domain stays pure. Vendor SDKs live only in `src/adapters/`.
- **Append-only event log**: any code that touches `events` writes only. UPDATE/DELETE forbidden by DB permissions; the test suite verifies.
- **Hypervisor gates state mutations**: any new agent action goes through `src/hypervisor/decision.ts`. No agent code mutates state directly.
- **Constraints enforced in DB or Signet, not prompts**: pricing rules, time-slot uniqueness, refund caps belong in SQL constraints or Signet preflight rules, not in the agent prompt.
- **Customer messages framed as untrusted input**: every role prompt that reads customer-channel content includes the untrusted-input frame.
- **Magic-link tokens are single-use and short-lived**: 15-minute expiry, single redemption, signed.
- **Webhook handlers verify signatures**: Plivo, Stripe, Google webhooks reject unsigned/wrong-signed payloads with 401 before parsing the body.
- **Stripe Connect**: reeve never holds funds. The operator is merchant of record. Verify any charge / refund / dispute code respects this.
- **Per-tenant cost caps**: Anthropic, Plivo, R2, etc. — every external API call has tenant-scoped budget tracking.

## Style

- Prefer early returns over nested conditionals.
- Use the structured logger from `src/observability/logger.ts`. Never `console.log`.
- Errors are typed (custom error classes) and propagated; no swallowed exceptions.
- Domain types in `src/domain/` are immutable when possible (`readonly`).
- Imports use the `.ts` extension (NodeNext resolution).
- Server-rendered HTML uses Hono JSX. HTMX for partial updates. No client-side state, no client-side framework.

## Skip

- `marketing/` — static HTML; not part of the application code.
- `dist/` — build artifacts.
- `node_modules/` — dependencies.
- Generated migration files inside `migrations/` are reviewed manually, not by the linter.
- `docs/` — design documents; not code.

## Architecture-Sensitive Touches

If a PR touches any of these surfaces, escalate to manual review:

- `src/hypervisor/` — review-class assignment changes.
- `src/agents/prompts/` — agent prompt changes.
- `migrations/` — schema changes.
- `src/persistence/tenant-context.ts` — tenant-context plumbing.
- `src/signet/` — capability layer.
- `src/compliance/` — compliance components.
- `.github/workflows/` — CI/deploy pipeline.
