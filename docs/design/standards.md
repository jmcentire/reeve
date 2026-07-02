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

## The visual language (starting palette)

The palette is the landed six-role, stone-neutral / emerald-positive scheme
(`src/web/design/tokens.ts` — the single source of truth). Semantic roles, not
raw colors:

| Role        | Family  | Use |
|-------------|---------|-----|
| `neutral`   | stone   | surfaces + body text (the workhorse) |
| `positive`  | emerald | success / approved / primary action |
| `warning`   | amber   | needs-attention / sensitive / in-progress |
| `danger`    | red     | error / overdue / destructive |
| `dangerAlt` | rose    | restricted-review accent |
| `info`      | sky     | informational / standard-review |

Fonts: `--font-sans` (the UI stack) and `--font-mono` (identifiers / code).

Every color in component CSS is a `var(--color-<role>-<shade>)` or
`var(--color-white|black)`; every font is a `var(--font-*)`. **Never a raw hex.**
Every foreground/background pair MUST pass WCAG AA (4.5:1 normal text, 3:1
large/UI) — proven by the contrast gate.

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

Catalog (Phase 0):

- **Button** (`.rv-button`) — a real `<button>`; variant on `data-variant`
  (`primary|secondary|danger`).
- **Card** (`.rv-card`) — a `<section>` with an optional `<h2>` header + body.
- **Badge** (`.rv-badge`) — an inline `<span>`; tone on `data-tone`.
- **FormField** (`.rv-field`) — accessible label↔input binding, `aria-required`,
  `aria-invalid` + `aria-describedby` → a `role="alert"` error node.
- **ReviewQueueItem** (`.rv-review-item`) — the end-to-end reference: a semantic
  `<article>` composing Badge + Button, review-class accent via
  `data-review-class`, actions as real `<form method="post">` posts (no JS
  required). This is the pattern a migrated page follows.

### Worked example — a correct component

```tsx
// STRUCTURE: semantic <button>, variant on a data-attribute (data, not design).
export const Button: FC<ButtonProps> = ({ variant = 'primary', type = 'button', children }) => (
  <button class="rv-button" type={type} data-variant={variant}>{children}</button>
);

// DESIGN: token-only CSS anchored to .rv-button; NO raw hex, NO utilities.
export const buttonStyle: ComponentStyle = {
  id: 'rv-button',
  css: `.rv-button { font-family: var(--font-sans); /* … */ }
.rv-button[data-variant="primary"] { background: var(--color-positive-700); color: var(--color-white); }`,
  // Declared pairs — every one must pass the WCAG AA contrast gate.
  colorPairs: [{ bg: { role: 'positive', shade: 700 }, fg: { base: 'white' } }],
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
