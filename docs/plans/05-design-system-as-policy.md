# Design System — Zen Garden Model (structure / data / design)

> **Supersedes the prior Tailwind-utility plan.** Direction set by Jeremy 2026-07-01
> (kindex `274ff788bff1`; the general factory principle is `3707cedaba62`). The earlier
> plan pointed at a Tailwind static build — utility-first, which bakes design into the
> markup. That is the exact entanglement this model rejects and is retired.

## Principle — three separate layers (csszengarden.com)

- **STRUCTURE** — semantic, accessible, AI-friendly HTML. Elements carry *meaning*
  (landmarks, ARIA, correct element types, stable component ids). Markup NEVER carries design.
- **DATA** — content, separate.
- **DESIGN** — CSS3 anchored to a component and its anchor element (`#chat-thread`,
  `#chat-thread .message`). Swap the stylesheet → restyle everything → touch no markup.

The **only** globals are truly-global concerns: **colors and fonts** (`:root` custom
properties). We do **not** render with JavaScript — JS is a user convenience, never required
(server-rendered HTML + optional progressive enhancement that draws from the same ruleset).

## Non-negotiables

- **No Tailwind / no utility classes in markup.** No inline `<style>` or raw hex outside the design layer.
- **Component-scoped CSS only**, anchored to component ids/classes. Globals limited to color + font tokens.
- A **component library** — reusable server-rendered components (semantic markup) + their component CSS.
- **Codified rules** on which styles may be used where, enforced **statically** (lint/gate) AND **programmatically**.
- Design **standards / language / guidance** expressed as prompts (AI workers) + written docs + code.
- **Changes to the design library go through an independent workflow + human review** (the general
  factory principle `3707cedaba62`). A feature module may COMPOSE approved components/tokens but may
  NOT add or alter design primitives.

## Salvageable from the landed work (PR #84 shell, 75145bf tokens/contracts/gate)

- `src/web/design/tokens.ts` → repurpose to emit `:root` custom properties (the only globals: colors + fonts).
- ID-anchored `ComponentContracts` → become the source of the component-anchored CSS rules.
- The WCAG contrast gate (`check-design-contrast.ts`) → keep; it validates token pairs, unchanged.

## What changes

- Emit real CSS3 (`:root` vars + component-anchored rules) from tokens + contracts → one built
  `design.css`, served same-origin.
- Migrate page markup from utility classes → semantic elements + anchor ids/classes composing
  library components.
- Drop the Tailwind CDN from the shell; tighten CSP to `'self'`.

## Phased plan (each slice verified + landed on `main`; the foundation COEXISTS with Tailwind until pages migrate)

### Phase 0 — Foundation (additive, no page migration; establishes the system + the pattern)
- **Token → CSS vars.** `tokens.ts` emits the `:root { --color-*, --font-* }` block (colors + fonts, the only globals).
- **CSS3 emitter.** From the `ComponentContracts`, generate component-anchored CSS rules → `design.css`
  component blocks. One built, same-origin `src/web/public/assets/design.css`.
- **Component library.** `src/web/design/components/*` — reusable server components (semantic markup +
  their component classes): the primitives (button, card, badge, table, form-field, nav, page landmarks)
  plus a few high-traffic components (chat-thread, review-queue item, dashboard card) FULLY styled in
  component CSS as the reference pattern.
- **Where-rules lint.** `ops/scripts/check-style-policy.ts`, wired into `make verify`: fails on utility
  classes / inline `<style>` / raw hex outside `src/web/design/**`; pages may use only component classes +
  tokens. This is the static half of the restricted write-path.
- **Design docs + AI-worker prompts.** `docs/design/standards.md` (visual language + component catalog +
  the rules) + a CLAUDE.md "Styling" section + the AI-worker directive (so a worker emits gate-passing,
  semantic, component-composed UI on the first try).
- **Contrast gate.** Keep; point it at the emitted CSS / contracts.

### Phase 1..N — Migrate pages/components off utilities
- Page-by-page (or component-by-component): replace utility-class markup with library components +
  semantic elements + anchor ids/classes. Verify visual equivalence (goldens re-based deliberately as the
  design formalizes), no-JS completeness, the contrast gate, and `known-ids` preservation.

### Final — Cut over
- Remove the Tailwind CDN from the shell; serve `design.css` + self-hosted htmx same-origin; CSP
  `default-src 'self'`. Fix the stale asset docs.

## The independent design-change workflow (the governed pathway)

- Only `src/web/design/**` may add/alter tokens, component CSS, or rules — the single governed pathway.
- A design-library change is proposed through an **independent workflow with human review**, NOT the
  feature pipeline. Enforced by `check-style-policy.ts` (static) + the human-reviewed design-change gate.
- For the factory: a generated feature module composes approved components/tokens and is gate-checked
  (`check-additive-only` already blocks it from touching `src/web/design/**`); a design primitive change
  is a separate, human-reviewed core change.

## Open questions for Jeremy

1. **Contrast target:** AA (4.5) site-wide, or AAA (7.0) for primary operator surfaces (dashboard/chat/review-queue)?
2. **Visual language:** keep the current stone-neutral / emerald-positive palette as the starting design,
   or is there a specific look you want the Zen-Garden stylesheet to express?
3. **Migration cadence:** big-bang all pages once the library is complete, or incremental page-by-page with
   both stylesheets coexisting during the transition (this plan assumes incremental)?
