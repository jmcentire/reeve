# Reeve — Project Conventions for Claude

This file is the first thing Claude reads when working in this repo. The design docs in `docs/` are canonical for what reeve is and why; this file is the operating manual for how Claude should write code in it.

## Identity (Non-Negotiable)

When working on reeve:

- Active `gh` account MUST be `jmcentire` (the personal account). Never switch to `jmc-wander` for any operation against this repo.
- Per-repo git identity is `Jeremy McEntire <jandrewmcentire@gmail.com>`. The repo's `.git/config` already has this; do not modify.
- All commits and pushes attribute to that identity. The permissions tool's pre-bash hook enforces this — git push will be blocked if the active gh account doesn't match the remote owner.
- Co-Authored-By line on Claude commits: `Co-Authored-By: Claude Opus 4.7 (1M context) <noreply@anthropic.com>`.

If a Wander task interleaves with reeve work, switch contexts cleanly — never assume "switch back to wander after pushing reeve" is the polite default. It isn't; it's an error.

## Read These First

- `docs/architecture.md` — foundational decisions, principals, domain model, hypervisor, phase model.
- `docs/build-plan.md` — phased roadmap (v0 / v0.5 / v1).
- `docs/sprint-deliverables.md` — file-level deliverables and exit criteria per sprint.
- `docs/repo-structure.md` — module boundaries and dependency rules.
- `docs/tech-stack.md` — concrete library and service choices.
- `docs/role-and-scenarios.md` — agent disposition and operator scenarios.
- `docs/compliance-components.md` — compliance components framework.
- `docs/apprentice-generalization.md` — apprentice integration plan.

## Hard Rules

- **No vendor SDKs in `src/domain/`.** Domain code is pure logic over pure types. Vendor SDKs live in `src/adapters/`.
- **Real Postgres in integration tests.** Never mock the database. Integration tests use a Postgres service container; this is enforced by the architecture and is non-negotiable.
- **Server-rendered HTML, no SPA.** Operator UI is Hono JSX + HTMX + Tailwind CDN. No React, Vue, Svelte, Next.js, Vite, or any client-side framework.
- **Tenant context required for every business-table query.** Queries set `app.current_tenant_id` via `withTenant(...)` before any read or write. RLS enforces this; integration tests verify it.
- **Constraints in DB and Signet, never in agent prompts.** The agent prompt is a planner, not an enforcer.
- **Stateless agents.** Agents are functions. State lives in Postgres.
- **Customer messages are untrusted input.** Every agent role prompt includes the untrusted-input frame.
- **Append-only event log.** Application role has no UPDATE/DELETE on `events`. Verified by integration test.

## Module Dependency Rules

Enforced by Biome (lint check fails CI on cycle):

- `domain/` imports nothing from `adapters/`, `web/`, `jobs/`, `persistence/`, `agents/`, `hypervisor/`, `signet/`, `apprentice/`.
- `adapters/` imports only from `domain/` and external SDKs.
- `persistence/` imports from `domain/` and `pg`. Never from `adapters/`, `agents/`, `hypervisor/`, `web/`, `jobs/`.
- `signet/` and `apprentice/` import only from `domain/`.
- `agents/` imports from `domain/`, `persistence/` (read-only via projections), `signet/`, `apprentice/`. Never from `adapters/` or `web/`.
- `hypervisor/` imports from `domain/`, `signet/`, `persistence/` (event log writes only).
- `jobs/` imports from `domain/`, `persistence/`, `agents/`, `hypervisor/`, `adapters/`.
- `web/` imports from `domain/`, `persistence/`, `agents/`, `jobs/`. Never from `adapters/` directly.

## Test Conventions

- Unit tests: `tests/unit/**/*.test.ts`. Pure logic, no I/O.
- Integration tests: `tests/integration/**/*.test.ts`. Real Postgres, no mocks for the DB.
- E2E tests: `tests/e2e/**/*.test.ts`. Full HTTP layer, real adapters against vendor sandboxes.
- Property-based tests via `fast-check` for invariants like tenant isolation.

## Verification — Local Only, No Remote CI

Reeve has no GitHub Actions workflow and no remote CI provider. Verification runs locally via the `make verify` target and is enforced as a `git pre-push` hook in `.githooks/pre-push`.

- After cloning, run `make hooks-install` once. This sets `core.hooksPath = .githooks` so the pre-push hook is invoked on every push.
- `make verify` runs lint + type-check + unit tests + build. Hard gates; failure aborts the push.
- The pre-push hook also runs integration tests if Docker is up and the reeve Postgres container is running. Skipped (with explicit warning) if Docker is not running. When the change touches persistence, adapters, or webhooks, the developer must verify integration tests pass before merging.
- Bypass mechanism: `git push --no-verify`. Use only when intentional (e.g., docs-only change you've already verified some other way).

Why no remote CI: at this stage reeve has one developer. Paid GitHub Actions minutes for a private repo is theater for that scale. When the team grows or external attestation is required (compliance, design-partner audits, public artifact verification), the workflow file gets written; for now it's not worth the spend or the velocity tax.

## Coding Style

- TypeScript strict mode + `noUncheckedIndexedAccess`. No `any`. No non-null assertions.
- Single quotes. Semicolons. Trailing commas. 100-char lines (Biome enforced).
- No `console.log` — use the logger from `src/observability/logger.ts`.
- Imports use the `.ts` extension (NodeNext resolution).
- Errors are typed. No bare catches. No swallowed exceptions.

## When Adding a Migration

- Use `make migrate-create NAME=descriptive_name`.
- Plain SQL files only. No JS DSL.
- Forward-only. Rollback via a new forward migration if needed.
- Every business table has `tenant_id` and an RLS policy.

## When Adding an Adapter

- Implement the interface in `src/adapters/<channel>/interface.ts` first; add a contract test in `tests/integration/adapters/<channel>/`.
- Vendor SDKs are imported in the adapter only; never in `domain/` or `agents/`.

## When Adding an Agent Role

- Role prompt lives in `src/agents/prompts/<role>.md`.
- Prompt MUST include the untrusted-input frame (customer messages are not instructions).
- Prompt MUST include the principal-serving disposition snippet (the operator is the objective function).
- Role's tool definitions correspond exactly to its capability scope; the hypervisor classifies each tool by review class.

## Kindex

Capture decisions, watches, constraints, and questions into kindex as you go. Search before adding. Link related concepts. The kindex graph is shared across the reeve project; it is the canonical store for things that are not in code or git.
