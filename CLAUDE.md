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

## Styling (Zen Garden) — Hard Rules

Reeve's UI follows the CSS-Zen-Garden model (plan 05; `docs/design/standards.md`): **STRUCTURE / DATA / DESIGN are separate.** Phase 0 (the foundation) is **additive** — it COEXISTS with the current Tailwind pages; do NOT migrate pages or remove the Tailwind CDN (that is Phase 1+).

- **Separation.** Markup carries *meaning*, never design. Elements are semantic + accessible (correct element types, landmarks, ARIA, stable anchor ids/classes). Design is CSS anchored to a component's class/id.
- **The only globals are COLORS and FONTS** — `:root` custom properties emitted from `src/web/design/tokens.ts`. Everything else is component-scoped.
- **Tokens only, no raw values.** In component CSS use only `var(--color-*)` / `var(--font-*)`. **No raw hex, no inline `style`, no utility classes** in `src/web/design/components/**` or any migrated page. (Allow-listed exceptions for raw-hex/inline-`<style>`: the pre-auth surface `web/auth/routes.tsx` + HTML-email files.)
- **The single governed home.** Only `src/web/design/**` may define tokens, component CSS, or rules. A feature module (or factory-generated module) may **compose** approved components + tokens but may **not** add or alter a design primitive.
- **No JavaScript required to render.** Server-rendered HTML is complete on its own; HTMX is progressive enhancement over the same endpoints, never a prerequisite.
- **A new component needs a contract + component CSS that passes the gates.** Add it under `src/web/design/components/**` as `{ semantic markup + stable anchor class; token-only CSS; declared `colorPairs` }`, register it in `components/index.ts`, run `make design-css` (commit the regenerated `src/web/public/assets/design.css`). It must pass the **contrast gate** (`make design-check`) and the **where-rules gate** (`make style-check`), both in `make verify`.
- **Design-library changes go through an independent, human-reviewed workflow** — never the feature pipeline. `ops/scripts/check-style-policy.ts` (static) + `check-additive-only.ts` enforce that a feature/factory diff touches zero design primitives.
- The pre-migration utility allow-list in `check-style-policy.ts` **shrinks** as pages migrate; a migrated page is removed and must then be utility-free.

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
- `web/design/` (the governed styling namespace, plan 05) is pure presentation over `domain/` types. It runtime-imports **only** `domain/` and other `web/design/` modules (plus external framework types like `hono/jsx`) — never `adapters/`, `agents/`, `jobs/`, `persistence/`, `hypervisor/`, `signet/`, `apprentice/`, `factory/`, or any other `web/` module (the shell is the ROOT pages import, not the reverse). Enforced by the `design-pure-presentation` depcruise rule. **Every server-rendered page's `<html>/<head>/<body>` chrome comes from `src/web/design/shell.tsx` — do not add a new `<head>`, a `cdn.tailwindcss.com` tag, or an htmx CDN tag to a page; pass the page's htmx version + body class + head extras to `<Shell>`.** (The pre-auth surface `web/auth/routes.tsx` and email HTML are deliberately separate.)
- `factory/` (the software-factory meta-plane, plan 06) imports from `domain/`, `persistence/`, `jobs/`, `adapters/` — it is jobs-like / control-plane. Never from `web/`. The lower layers (`domain/`, `adapters/`, `persistence/`, `signet/`, `apprentice/`, `agents/`, `hypervisor/`) must never import from `factory/`; only `jobs/` (e.g. the scheduler's demo reaper) and `web/factory/` reach into it. The web-facing factory surface `web/factory/` (Phase 1) follows the ordinary `web/` rule — never a direct `adapters/` import.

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

The registry refactor this section once anticipated has **largely landed** — the central dispatch/policy switches are gone and first-party roles/actions self-register at module load. Adding a role today:

1. `src/agents/prompts/<role>.md` — role prompt with the untrusted-input frame (customer messages are not instructions) AND the principal-serving disposition snippet (the operator is the objective function).
2. `src/agents/<role>.ts` — tool definitions (`AgentTool[]`), the per-turn function (`runRoleTurn(args)` style), tool dispatch.
3. `src/domain/role-catalog.ts` — `registerRole({...})` with the `RoleDefinition`. The role catalog + its parity test are the source of truth; there is no separate `createRole` ceremony.
4. `src/jobs/outbound-action.ts` — `registerActionHandler(actionType, handler)` for each new shippable action type. The old dispatch `switch` is gone.
5. `src/hypervisor/policies.ts` — `registerPolicyRule(key, rule)` for operator-configurable constraints. The old `applyRule` switch is gone.
6. `src/hypervisor/review-classes.ts` — only for a first-party type you want in the compile-time `ActionType` union + exhaustive `DEFAULT_REVIEW_CLASS` record (an autocomplete/exhaustiveness aid, not a requirement). A **new** first-party action does **not** need a Record entry: `defaultReviewClassFor` resolves Record → overlay → fail-safe `sensitive`, and `defineAction(...)` (see below) registers the class into the overlay. An unknown action type fails safe to `sensitive`.
7. `src/jobs/scheduler.ts` — pg-boss work + cron schedule if the role runs on a tick.
8. Tests across `tests/unit/<role>.test.ts` and `tests/integration/agents/<role>.test.ts`.

**Adding a first-party action (not a whole role): use `defineAction(...)`.** A new first-party action/feature is added in its own module via `defineAction({ type, reviewClass, category, dispatch, handler?, escalationRules?, name, description, inputSchema })` from `src/jobs/define-action.ts`. One atomic, collision-guarded call fans out over the existing primitives — `registerActionTypeReviewClass` (review-class overlay), `registerActionCategory` (category overlay), `registerActionHandler` (when `dispatch: 'shipper'`), `registerEscalationRule` (each rule), and the standalone action catalog (`registerCatalogAction`) — so the enforcement facets can never drift from the catalog metadata. **A defineAction'd action touches ZERO of `review-classes.ts`, `operator-authority.ts`, `classifier.ts`, `outbound-action.ts`, or `policies.ts`** — it flows entirely through the overlays. It lives in `jobs/` because that is the only layer allowed to runtime-import all three of the handler (jobs), review-class/escalation (hypervisor), and category (domain) registries. Category is **required**; omitting it fails closed to `unclassified` (owner-only). A duplicate/reserved type throws `DefineActionError` (pre-flighted, all-or-nothing); any residual dup is a loud boot crash, never a silent partial. See `tests/unit/define-action.test.ts` for the exit-criterion demonstration.

**Remaining core edits (the still-open registry gaps — see `docs/plans/02-module-registry-gap-closing.md`).** The action-facet gaps are **closed** (P0–P4): category is fail-closed + registrable (`registerActionCategory`), escalation is a registry (`registerEscalationRule`), and `defineAction()` is the zero-core-file entry point for a new first-party action type. The `ActionType` union + `DEFAULT_REVIEW_CLASS` record remain **only as optional first-party autocomplete/exhaustiveness aids** — kept, not required. What is still closed and DOES force a core edit: the `RoleId` union (`role-catalog.ts`) and the `ToolGateName` union (`src/agents/role-gating.ts`) — a genuinely new *role* or *tool gate* still extends those unions (P5, deferred by decision: keep closed for v0/v1). Plugin-contributed extensions are namespaced + collision-guarded + loader-registers schema/category, but per-tenant scoping (P6) is not built; **until it lands, do not load untrusted plugins.**

Any change — including a new role — is scoped, verified, recorded, and reviewed per `docs/DEVELOPMENT-PROCEDURE.md`.

## Development Procedure & Standards

reeve is built to a production-grade, regulated-industry bar. The full method lives in `docs/DEVELOPMENT-PROCEDURE.md` (reeve's adaptation of the production-build playbook at `~/Code/tools/production-build-playbook`); read it before non-trivial work. In brief:

- **Division of labor.** This is a two-person project — Jeremy and Claude. Jeremy directs product; he does not make git commits and does not gate work through PR review. Claude owns `main` directly: it implements, verifies, self-reviews, and commits verified work straight to `main`. There is no Codex coordinator and no PR/accept ceremony — that multi-actor model is retired for this repo. Quality is enforced by the gates below, not by a second git actor.
- **Seven non-negotiables** (every change, in its own domain): (1) fail closed on the hazards — authorization/identity, data integrity, privacy boundaries, safety decisions, irreversible/legal effects, required audit; (2) single authoritative owner per fact, mutated atomically with its audit evidence; (3) least privilege; (4) full auditability; (5) no silent failure — errors typed, structured, handled, never swallowed; (6) honesty in docs and self-reports — nothing marked done that is partial, every satisfied control cites its enforcing artifact, residual risk named with a human owner; (7) live-verified, not self-attested.
- **How a slice ships.** Bounded scope → implement → `make verify` (+ real-Postgres integration when persistence/adapters/webhooks are touched) → adversarial self-review → Kindex records → **commit directly to `main`**. No branches, no PRs, no long-lived worktrees: the resting state is always a clean single-branch `main` (no pending PRs, no uncommitted changes, no stray branches/worktrees). Ephemeral worktrees are acceptable *during* parallel implementation but must be consolidated onto `main` and removed. DONE means independently verified (make verify + integration green), not "the code is written."

## Kindex

Capture decisions, watches, constraints, and questions into kindex as you go. Search before adding. Link related concepts. The kindex graph is shared across the reeve project; it is the canonical store for things that are not in code or git.
