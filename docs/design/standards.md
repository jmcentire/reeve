# Reeve Design Standards — the Zen-Garden model

> Canonical rules for Reeve's server-rendered UI. Direction set by Jeremy
> (kindex `274ff788bff1`; factory principle `3707cedaba62`). This is Phase 0 of
> `docs/plans/05-design-system-as-policy.md` — the FOUNDATION. It is **additive**
> and **coexists** with the current Tailwind pages until they migrate (Phase 1+).

## The model: STRUCTURE / DATA / DESIGN (three separate layers)

Borrowed from [CSS Zen Garden](https://csszengarden.com): the same HTML,
restyled entirely by swapping the stylesheet, touching no markup.

- **STRUCTURE** — semantic, accessible, AI-friendly HTML. Elements carry
  *meaning* (correct element types, landmarks, ARIA, stable anchor ids/classes).
  **Markup never carries design** — no utility classes, no inline `style`, no raw
  hex.
- **DATA** — content, kept separate from both structure and design.
- **DESIGN** — CSS3 anchored to a component and its anchor element
  (`.rv-button`, `.rv-review-item[data-review-class="restricted"]`). Swap the
  stylesheet → restyle everything → touch no markup.

**The only globals are COLORS and FONTS** — `:root` custom properties. Everything
else is component-scoped. **No JavaScript is required to render**: the server
emits complete HTML; JS (HTMX) is a progressive enhancement over the same
endpoints, never a prerequisite.

## The visual language — "Dispatch"

`src/web/design/tokens.ts` is the single source of truth. It carries TWO layers:

**Legacy roles** (frozen — they back the coexisting Tailwind pages and the
family→role resolver the conformance/soundness gates run over them; do not
touch):

| Role        | Family  | Use |
|-------------|---------|-----|
| `neutral`   | stone   | legacy surfaces + body text |
| `positive`  | emerald | success / approved |
| `warning`   | amber   | needs-attention / sensitive |
| `danger`    | red     | error / overdue / destructive |
| `dangerAlt` | rose    | restricted-review accent |
| `info`      | sky     | legacy informational / standard-review |

**Dispatch roles** (additive; used ONLY by the `.rv-*` library — the design
language for reeve's console: trustworthy, calm, in-control, low-cognitive-load):

| Role       | Ramp           | Use |
|------------|----------------|-----|
| `slate`    | cool blue-grey | surfaces + text — the workhorse (deliberately NOT warm stone) |
| `brand`    | deep teal      | the single confident primary/brand accent, used sparingly (`brand-700` = `#0e7c6b`) |
| `steel`    | muted steel-blue | the `info` semantic (calm, distinct from bright sky) |
| `positive` | emerald        | approved (status-edge) — reused from legacy |
| `warning`  | amber          | held (status-edge) — reused from legacy |
| `danger`   | red            | blocked / destructive (status-edge) — reused from legacy |

**Scale tokens** (also `:root` custom properties, the one shared scale — "one
scale, tokens everywhere"): `--space-*` (4px grid), `--radius-*` (crisp small),
`--text-*` (type ramp), `--weight-*`, `--leading-*`, `--border-width`,
`--edge-width` (the action-card status edge), `--focus-ring-width`.

**Fonts:** `--font-body` (a legible humanist sans — legibility wins for running
text), `--font-display` (a grotesque with quiet character for headings),
`--font-mono` (the ledger's DATA face: ids, amounts, phone/email, audit-chain
hashes — the "precise record" signal), plus `--font-sans` (a coexistence alias
of body). All are same-origin system stacks leading with a private `'Reeve …'`
family so a self-hosted face can drop in later — no remote CDN, tight CSP.

Every color in component CSS is a `var(--color-<role>-<shade>)` or
`var(--color-white|black)`; every font is a `var(--font-*)`; spacing/type/radius
use the scale tokens. **Never a raw hex.** Every foreground/background pair MUST
pass WCAG AA (4.5:1 normal text, 3:1 large/UI) — proven by the contrast gate.

## The build: tokens → `:root`, components → CSS → `design.css`

- `src/web/design/tokens.ts` — palette + font DATA (the only globals).
- `src/web/design/emit-css.ts` — a **pure, deterministic** emitter: the palette →
  `:root { --color-*, --font-* }`, then every library component's CSS. It is the
  authoritative formatter of the built artifact.
- `ops/scripts/build-design-css.ts` (`make design-css`) — writes the emitter's
  output to `src/web/public/assets/design.css` (a **committed generated
  artifact**; biome ignores it, the emitter owns its bytes). `--check` (in `make
  verify`) fails closed if the committed file is stale.
- `src/web/server.ts` — serves `/assets/*` same-origin via `serveStatic` (dist/
  in a compiled deploy, src/ under tsx).
- `src/web/design/shell.tsx` — references `/assets/design.css` in the shared
  `<head>`, **alongside** the Tailwind CDN (coexistence; the `.rv-*` rules match
  only library components, so it is zero-pixel for the current utility pages).

## The component library (`src/web/design/components/`)

A library component is two co-located things: **semantic markup** with a stable
anchor class, and a **`ComponentStyle`** (`{ id, css, colorPairs }`) — the
token-only CSS anchored to that class + the bg/fg pairs it declares. Adding one =
adding its module to `components/index.ts` (the one governed entry point).

Catalog (Dispatch library):

- **PageHeader** (`.rv-page-header`) — a `<header>` landmark: brand wordmark, the
  page `<h1>` + context, and the operator's role + current "hat".
- **Nav** (`.rv-nav`) / **BackLink** (`.rv-back-link`) — real `<a>` navigation;
  current page via `aria-current="page"`.
- **Section** (`.rv-section`) — a `<section>` named by its `<h2>` (aria-labelledby).
- **Card** (`.rv-card`) — a `<section>` surface with an optional `<h2>` + body.
- **Button** (`.rv-button`) — a real `<button>`; variant on `data-variant`
  (`primary`=brand / `secondary`=slate / `danger`).
- **FormField** (`.rv-field`) / **Select** (`.rv-select`) / **Textarea**
  (`.rv-textarea`) — accessible label↔control binding, `aria-required`,
  `aria-invalid` + `aria-describedby` → a `role="alert"` error node; server-rendered
  selection/value (no JS).
- **Badge** (`.rv-badge`) — an inline `<span>`; tone on `data-tone`
  (`neutral|positive|warning|danger|info|brand`), aligned to the status colors.
- **DataList** (`.rv-data-list`) — a `<dl>` identity / key-value panel; values in
  the mono face via `mono` (the "precise record" signal).
- **Table** (`.rv-table`) — a real `<table>` (`<caption>`/`<thead scope>`/`<tbody>`)
  for the roster / tickets lists; numeric columns in mono.
- **Callout** (`.rv-callout`) — the status boxes: `data-tone`
  (`info|caution|danger|positive`); danger defaults to `role="alert"`.
- **EmptyState** (`.rv-empty-state`) — the "nothing here yet — do X" pattern.
- **FilterTabs** (`.rv-filter-tabs`) — the tickets status filter as real link tabs;
  active via `aria-current="true"`.
- **ReviewQueueItem** (`.rv-review-item`) — the review-class reference: a semantic
  `<article>` composing Badge + Button, sensitivity accent via `data-review-class`.
- **ActionCard** (`.rv-action-card`) — **the signature.** reeve's core loop: a
  proposed action as an `<article>` with a LEFT STATUS-EDGE keyed on `data-status`
  (proposed=teal, approved=emerald, held=amber, blocked=red), scannable mono facts
  (composed DataList), a status Badge (state is never color alone), and approve /
  decline as real `<form method="post">` posts. No JavaScript required.

### Worked example — a correct component

```tsx
// STRUCTURE: semantic <button>, variant on a data-attribute (data, not design).
export const Button: FC<ButtonProps> = ({ variant = 'primary', type = 'button', children }) => (
  <button class="rv-button" type={type} data-variant={variant}>{children}</button>
);

// DESIGN: token-only CSS anchored to .rv-button; NO raw hex, NO utilities.
export const buttonStyle: ComponentStyle = {
  id: 'rv-button',
  css: `.rv-button { font-family: var(--font-body); padding: var(--space-2) var(--space-4); }
.rv-button[data-variant="primary"] { background: var(--color-brand-700); color: var(--color-white); }`,
  // Declared pairs — every one must pass the WCAG AA contrast gate.
  colorPairs: [{ bg: { role: 'brand', shade: 700 }, fg: { base: 'white' } }],
};
```

## The codified rules (enforced, not aspirational)

Enforced by `make verify` (`ops/scripts/check-style-policy.ts` = `make
style-check`, plus the contrast + emitter gates):

1. **No utility classes** in `src/web/design/components/**` or any migrated page.
   The current ~24 Tailwind pages are on a **pre-migration allow-list** that
   **shrinks** as pages migrate; a migrated page is removed and must be
   utility-free.
2. **No raw hex** in markup outside `src/web/design/**` (HTML email + the
   pre-auth surface are the allow-listed exceptions).
3. **No inline `<style>`** outside `src/web/design/**` (same allow-list).
4. **No design token / CSS / rule** defined outside `src/web/design/**` — that is
   the single governed home.
5. **Every declared color pair passes WCAG AA** (`components.test` + the contrast
   gate over the contracts).
6. **No JavaScript required to render** — server-rendered, HTMX is enhancement.

## The governed change workflow (the restricted write-path)

Only `src/web/design/**` may add or alter tokens, component CSS, or rules — the
single governed pathway. A design-library change (a new primitive, a token, a
rule) goes through an **independent, human-reviewed workflow**, NOT the feature
pipeline. A feature module (or a factory-generated module) may **compose**
approved components + tokens but may **not** add or mutate design primitives;
`check-style-policy.ts` (static) + `check-additive-only.ts` enforce this.

## Migration (Phase 1+, not this slice)

Page-by-page: replace utility markup with library components + semantic elements
+ anchor ids/classes; remove the page from the allow-list; re-verify visual
equivalence (goldens deliberately re-based), no-JS completeness, the contrast
gate, and `known-ids`. Final cutover drops the Tailwind CDN and tightens CSP to
`'self'`.
