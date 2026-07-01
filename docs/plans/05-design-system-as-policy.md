# Execution Plan — Design-System-as-Policy for Reeve

> **Status:** Proposal / not yet scheduled. Author: planning pass.
> **Scope:** The server-rendered web surface (`src/web/**`). Establishes a governed styling system — a shared shell, a built stylesheet, codified palette tokens, ID-anchored component contracts, and a contrast **rule engine wired into `make verify`** — plus a restricted write-path so only a specific governed code pathway may add or change CSS or the rules.
> **Non-goal:** A visual redesign. Phases 0–2 are a *zero-pixel-diff* refactor; new policy bites only from Phase 4 onward.

---

## 0. Why this exists (verified ground truth)

Reeve has **three divergent styling systems and no shared anything**:

1. **Tailwind-utility pages (23 server-rendered HTML files).** Every page declares its own `<html><head><body>` and pulls the **Tailwind Play CDN** (`https://cdn.tailwindcss.com`, **27 occurrences** — several files include it twice) plus an htmx CDN tag. Verified files with their own `<head>`: `src/web/admin/console.tsx`, `src/web/auth/accept-invite.tsx`, `src/web/onboarding/routes.tsx`, `src/web/operator/{analyst,audit-chain,chat,customers,dashboard,integrations,notifications,public-profile,review-queue,roles,settings,team,tickets,witness-inbox}.tsx`, `src/web/public/{profile,booking}.tsx`, `src/web/saas/{onboarding,signup}.tsx`. Example head: `src/web/operator/dashboard.tsx:130-136`.
2. **Auth pages — hand-rolled inline `<style>` + hardcoded hex.** `src/web/auth/routes.tsx:213-226` (`layout()`) uses literal `#1c1917 / #fafaf9 / #57534e / #d6d3d1 / #b91c1c` — stone-ish values, hardcoded, not tokens.
3. **Marketing emails — a third palette.** `src/web/marketing/beta-interest.ts:276-279`: Georgia serif, `#1a1814` text on `#f5f1e8`, `#14392a` links. This is **email HTML** — it *must* inline styles and cannot be governed by a shared stylesheet.

**No `tailwind.config`, no `styles.css`, no CSS variables, no design tokens.** 100% inline utility classes. The de-facto palette (by class-frequency tally over `src/web/`) is:

| token role | family | usages |
|---|---|---|
| neutral | `stone` | 583 |
| positive | `emerald` | 65 |
| warning | `amber` | 61 |
| danger | `red` | 50 |
| danger (accent) | `rose` | 28 |
| info | `sky` | 21 |
| **outliers** | `slate` (3), `blue` (2) | 5 |

The `blue` outliers are `bg-blue-100 text-blue-800` "first answer in" badges in `src/web/operator/witness-inbox.tsx:136-137`; `slate` appears in a handful of spots. These are drift to be normalized when the palette is codified.

**htmx version drift:** `@1.9.10` on `{analyst, audit-chain, dashboard, notifications, public-profile, settings, team}`; `@2.0.3` on `{admin/console, onboarding/routes, chat, customers, review-queue, tickets}`. Several Tailwind pages (`witness-inbox`, `profile`, `booking`, `roles`, `saas/*`) ship no htmx at all. **No CSP, no SRI** on any CDN `<script>`; public pages (`profile.tsx`, `booking.tsx`) load third-party CDN scripts and share the `path=/` session cookie with `/operator` and `/admin`.

**Two assets we keep and build on:**
- A clean **structured-data → markup boundary** already exists: `src/web/operator/views.tsx` renders a discriminated-union `ViewPayload` (`ViewRenderer`, lines 15-19 and 91-109). The agent emits structured data; the web module owns all HTML. The header comment (lines 1-9) states the invariant: *"The agent never produces HTML directly… the agent can't inject arbitrary HTML by gaming a tool argument."* This is the model for the restricted write-path.
- **HITL surfaces** exist: `src/web/operator/review-queue.tsx` and `src/web/operator/witness-inbox.tsx`.

**Stable IDs are htmx swap targets, not a component hierarchy.** Verified `hx-target` values: `#team-section` (×6), `#public-profile-form` (×3), `#voice-profile-section`, `#tenant-rows`, `#onboarding-shell`, `#inbox-section`, `#delete-result`, `#chat-thread`, `#chain-status`, `#analyses-thread`; plus `#dashboard-bell`, `#queue-list`, `#notification-prefs-section` and form-field ids. **Any migration MUST preserve these ids verbatim — htmx behavior depends on them.**

**Verification harness (what we wire into):** `Makefile:57` → `verify: lint depcruise type-check test build`, enforced by `.githooks/pre-push`. `depcruise` (`Makefile:124`) is the existing static module-boundary gate (GAP-F-010). Gate scripts are the established pattern: `ops/scripts/{check-prod-env,check-release-evidence,check-fly-schema-parity}.ts`, each run via `npx tsx`. **No Tailwind / PostCSS / bundler deps today** (`package.json` devDeps: biome, tsx, tsc, vitest, dependency-cruiser). `build` is `tsc -p tsconfig.build.json`.

**Stale docs to fix:** `docs/repo-structure.md:~136-140` claims a `src/web/render/{layout,chat-message,review-card,customer-profile}.tsx` tree and `public/{styles.css, htmx.min.js, reeve.svg}` — **none exist**. `docs/tech-stack.md:~39-40` says "Tailwind via CDN for v0 (one `<link>` tag in the layout)… served from `public/htmx.min.js`" — also false on both counts.

**Why the Play CDN cannot stay:** `https://cdn.tailwindcss.com` ships a *client-side JIT compiler*. It generates classes in the browser at runtime, so there is no build-time artifact whose resolved token values we can inspect. A contrast invariant that must **fail a gate** requires the resolved bg/fg luminances to be known *before* the page ships. The Play CDN structurally cannot provide that. It is also explicitly "not for production" per Tailwind's own docs. It goes.

---

## Design overview (the target state)

A new pure-data + rendering namespace under the existing `web/` boundary:

```
src/web/design/
  tokens.ts            # SINGLE SOURCE OF TRUTH: palette tokens as pure TS data (no vendor SDK)
  email-tokens.ts      # SEPARATE palette for email surfaces (Georgia-serif brand)
  shell.tsx            # the ONLY <html>/<head>/<body> in the app; injects built CSS + htmx
  contracts/           # ID-anchored component contracts (static hierarchy + bg/fg pairings)
    index.ts           # contract registry
    *.contract.ts      # one per governed component (chat, review-queue, dashboard, …)
  rules.ts             # the contrast/relationship rule DSL types + evaluator (pure)
tailwind.config.ts     # imports tokens.ts → theme.extend.colors (tokens drive the build)
src/web/public/assets/
  styles.css           # BUILT artifact (Tailwind CLI output), served same-origin
  htmx.min.js          # self-hosted, ONE pinned version
ops/scripts/
  check-design-contrast.ts   # the gate (wired into make verify)
  check-style-policy.ts      # the restricted-write-path enforcer (no inline style/hex/CDN outside design/)
```

`tokens.ts` is the keystone: `tailwind.config.ts` imports it to drive the CSS build, *and* `rules.ts` imports it to resolve luminances. One source, two consumers — consistent with the JS LAW principle that a second checker must draw from the **same ruleset**, never a parallel copy.

`depcruise` rules to add: `src/web/design/{tokens,email-tokens,rules}.ts` import **nothing** from `adapters/`, `agents/`, vendor SDKs (pure data + math); `shell.tsx` and `contracts/**` import only `domain/` + `design/`. Every page may import `design/`.

---

## Phase 0 — Inventory, snapshot, freeze

**Goal:** Make the refactor provably zero-pixel. Nothing ships.

**Files:**
- `tests/unit/web/snapshots/*.html` — golden `renderToString` output for each of the 23 page components, rendered with fixture props (no DB; these components are pure given props).
- `tests/unit/web/page-shell-inventory.test.ts` — asserts the current count of `<head>` blocks, CDN tags, and htmx-version split, so Phase 1–2 can assert "**→ 0** non-shell heads / **→ 0** CDN tags / **→ 1** htmx version."

**Steps:**
1. Enumerate the 23 page components and the exact `hx-target`/`id` set (already captured above) into a frozen fixture `tests/unit/web/known-ids.json`.
2. Snapshot each page's rendered HTML (Hono `hono/jsx/dom` or `renderToString`) under representative props.
3. Record the per-page htmx version and body-class string.

**Exit criteria:**
- [ ] Golden snapshots committed for all 23 pages.
- [ ] A test enumerates and pins all `hx-target` ids and form-field ids; it fails if any disappears.
- [ ] `make verify` green with the new tests (they only assert the *current* state).

---

## Phase 1 — Shared Shell FIRST (the only home for policy)

**Goal:** Introduce `src/web/design/shell.tsx` and migrate all 23 pages off their duplicated `<head>`/`<body>` blocks **with no visual change and no id change.** This is point 1 and it lands before anything else, because the shell is the only place a built stylesheet, CSP-friendly asset references, and a single htmx tag can live.

**Files:**
- **New** `src/web/design/shell.tsx`:
  ```tsx
  export interface ShellProps {
    readonly title: string;
    readonly htmx?: boolean;          // include the self-hosted htmx tag (default true)
    readonly bodyClass?: string;      // override; default 'bg-stone-50 text-stone-900 font-sans'
    readonly head?: JSXNode;          // per-page extras (canonical link, og tags, JSON-LD)
    readonly children: JSXNode;
  }
  export const Shell: FC<ShellProps> = (p) => (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{p.title}</title>
        <link rel="stylesheet" href="/assets/styles.css" />
        {p.htmx !== false ? <script src="/assets/htmx.min.js" defer /> : null}
        {p.head}
      </head>
      <body class={p.bodyClass ?? 'bg-stone-50 text-stone-900 font-sans'}>{p.children}</body>
    </html>
  );
  ```
  > In Phase 1 only, `styles.css`/`htmx.min.js` references can coexist with the CDN behind a build flag, OR Phase 1 keeps the CDN `<script>` inside the shell's `head` slot temporarily so the cutover (Phase 2) is a one-file change. Recommended: **keep CDN in the shell for Phase 1**, so Phase 1 is purely "collapse 23 heads into 1" with identical output.
- **Edit** all 23 page files: replace the `<html>…<head>…<body class=…>{content}</body></html>` wrapper with `<Shell title=… bodyClass=… head={…}>{content}</Shell>`. The `{content}` — including every `hx-target` id, `#dashboard-bell`, `#chat-thread`, etc. — is moved **verbatim**. Examples: `dashboard.tsx:128-226` → body content unchanged; `chat.tsx:151-159`; `witness-inbox.tsx:76-112`; `profile.tsx:103-127` passes its canonical/og/JSON-LD tags via the `head` slot (`profile.tsx:109-125`).

**Per-page divergences to absorb:** `chat.tsx:159` uses `bg-stone-50 text-stone-900 antialiased` (no `font-sans`) — pass `bodyClass`. `profile.tsx` needs the `<link rel=canonical>`, OG/Twitter meta, and the `application/ld+json` script (`profile.tsx:115-125`) via `head`.

**Exit criteria:**
- [ ] **Zero** `<head>` blocks remain outside `shell.tsx` and the two intentionally-separate surfaces (`auth/routes.tsx`, email files) — verified by `tests/unit/web/page-shell-inventory.test.ts`.
- [ ] Every Phase-0 golden snapshot is **byte-identical** (the shell emits the same head/body; if a snapshot legitimately reorders head tags, the diff is reviewed and re-frozen once).
- [ ] All `hx-target` ids and form ids still present (`known-ids.json` test green).
- [ ] `make verify` green.

---

## Phase 2 — Replace the Play CDN with a built stylesheet; self-host & unify htmx

**Goal:** Point 2 + the htmx/asset part of point 8. Swap the runtime JIT CDN for a static, inspectable artifact.

**Decision: static Tailwind build over hand-authored CSS.** A `tailwind.config.ts` whose `theme` is *driven by `tokens.ts`* gives us (a) the existing ~700 utility usages keep working unchanged, and (b) the resolved token values exist as data the rule engine can read. Hand-authoring ~700 classes' worth of CSS would be churn with no upside. Use the **Tailwind CLI** (standalone binary or `@tailwindcss/cli`) — **no PostCSS pipeline, no bundler** (preserves "zero bundler"). One command scans `src/web/**/*.tsx` for class usage and emits `src/web/public/assets/styles.css`.

**Files:**
- **New** `tailwind.config.ts` — `content: ['src/web/**/*.tsx']`, `theme.extend.colors` imported from `src/web/design/tokens.ts` (placeholder pass-through in this phase; real token names land Phase 3). A `safelist` covering classes assembled in template literals (e.g. the conditional class strings in `dashboard.tsx` `PhaseBadge` 295-303, `views.tsx` 135-139). **Verified low risk:** a scan for interpolated color fragments (`bg-${…}`, `${x}-100`) returned **empty** — all dynamic classes are conditionals choosing between *full literal* strings, which the content scanner catches.
- **New** `src/web/public/assets/htmx.min.js` — self-hosted, **pinned to one version** (recommend `2.0.x`, the newer of the two in use). Remove all `unpkg.com/htmx.org@…` tags (now centralized in the shell anyway).
- **Edit** `Makefile` — add `assets: ` target (`tailwindcss -i … -o src/web/public/assets/styles.css --minify`) and make `build` depend on it: `build: assets tsc-build`. The shell already references `/assets/styles.css` and `/assets/htmx.min.js`.
- **Edit** `src/web/server.ts` — mount a same-origin static handler for `/assets/*` (`serveStatic` from `@hono/node-server/serve-static`). **⚠ Coordinate — see §Codex-coordination; `server.ts` is being live-edited.**
- **Remove** the CDN `<script>` from `shell.tsx` `head` (the Phase-1 temporary).

**Exit criteria:**
- [ ] **Zero** `cdn.tailwindcss.com` references in the repo (`grep` count → 0).
- [ ] **One** htmx version, served from `/assets/htmx.min.js`; **zero** `unpkg.com` references.
- [ ] `make assets` produces `styles.css`; pages render visually equivalent to Phase 0 goldens (manual diff on `/operator/dashboard`, `/operator/chat`, `/p/:slug`, `/operator/review-queue`).
- [ ] `/assets/*` served same-origin; no third-party origin in any page.
- [ ] standards/uplift track has landed the Tailwind CLI dependency and pinned its version (**hard dependency — Phase 2 cannot complete without it**).

---

## Phase 3 — Codify the de-facto palette as TOKENS

**Goal:** Point 3. Formalize existing practice (the ~700 usages) as named tokens; eliminate the `slate`/`blue` outliers.

**Files:**
- **New** `src/web/design/tokens.ts` — pure data, the single source of truth:
  ```ts
  // Semantic role → Tailwind family + the canonical hex per shade we use.
  export const palette = {
    neutral:  { family: 'stone',   shades: { 50:'#fafaf9', 100:'#f5f5f4', /* … */ 900:'#1c1917' } },
    positive: { family: 'emerald', shades: { 50:'#ecfdf5', 100:'#d1fae5', 200:'#a7f3d0', 900:'#064e3b' } },
    warning:  { family: 'amber',   shades: { 50:'#fffbeb', 100:'#fef3c7', 200:'#fde68a', 900:'#78350f' } },
    danger:   { family: 'red',     shades: { 700:'#b91c1c', /* … */ } },
    dangerAlt:{ family: 'rose',    shades: { /* … */ } },
    info:     { family: 'sky',     shades: { /* … */ } },
  } as const;
  // The site-wide color tokens a module MAY legitimately apply to fonts in its own context.
  export const fontColorTokens = ['neutral','positive','warning','danger','info'] as const;
  ```
  Hex values are Tailwind's published defaults (so the CSS build and the rule engine agree on luminance).
- **Edit** `tailwind.config.ts` — `theme.extend.colors` derived from `palette` (keep the Tailwind family names as aliases so existing classes need **no rewrite**).
- **Edit** `src/web/operator/witness-inbox.tsx:136-137` — replace `bg-blue-100 text-blue-800` with the `info` token (`sky`). Sweep the remaining `slate`/`blue` outliers.
- **New** `tests/unit/web/palette-tokens.test.ts` — asserts every color utility in `src/web/**` resolves to a family in `palette` (fails on a re-introduced `slate`/`blue`/`indigo`/etc.).

**Policy statement (codified here, enforced Phase 4-5):** Site-wide **color and font tokens MAY be global**. A module **MAY apply a site-wide color token to its fonts in its own context**, and **MAY choose font-weight** freely. What a module may **not** do is invent a color outside the token set, or pair tokens in a way that fails contrast (Phase 5).

**Exit criteria:**
- [ ] `tokens.ts` exists; `tailwind.config.ts` derives colors from it.
- [ ] `palette-tokens.test.ts` green; **zero** off-palette color utilities (`slate`/`blue`/etc. removed).
- [ ] No visual diff beyond the intended outlier normalizations.

---

## Phase 4 — ID-anchored component contracts

**Goal:** Point 4. Define a scheme where CSS/policy targets **known component IDs against a documented static HTML hierarchy per component** — *not* root-anchored, *not* blanket-applied to every element.

**Concept:** Each governed component declares a **contract**: the component's anchor `id` (or a stable class when no id exists), the static element subtree beneath it, and the **bg/fg token pairing** that applies at each node. The contract is the documented hierarchy. CSS may be authored to target these ids; the rule engine (Phase 5) reads the same contract.

**Files:**
- **New** `src/web/design/contracts/index.ts` — the `ContractRegistry` (array of `ComponentContract`).
- **New** `src/web/design/rules.ts` — the contract type (shared by Phase 5):
  ```ts
  export interface ColorPair {                 // a resolved bg/fg relationship
    readonly bg: TokenRef;                      // e.g. { role:'neutral', shade:50 } or 'surface-white'
    readonly fg: TokenRef;                      // e.g. { role:'neutral', shade:900 }
    readonly text?: 'normal' | 'large' | 'ui';  // selects the WCAG threshold
  }
  export interface ContractNode {
    readonly selector: string;                  // id-anchored: '#chat-thread', or '#chat-thread .bubble'
    readonly pair: ColorPair;                   // the bg/fg that applies AT this node
    readonly children?: readonly ContractNode[];
  }
  export interface ComponentContract {
    readonly id: string;                        // anchor, e.g. 'chat-thread'
    readonly file: string;                      // source-of-truth component path
    readonly root: ContractNode;                // the documented static hierarchy
  }
  ```
- **New** `src/web/design/contracts/*.contract.ts` — one per governed surface, starting with the highest-traffic ones whose ids already exist: `chat-thread`, `queue-list` (review-queue), `inbox-section` (witness-inbox), `dashboard` cards, `public-profile-form`, `team-section`. Each contract's tree mirrors the component's actual static JSX structure.
- **New** `tests/unit/web/contracts.test.ts` — for each contract, render the component and assert its emitted markup actually contains the anchor `id` and the declared child selectors (the contract can't drift silently from the component).

**Exit criteria:**
- [ ] A contract exists for every governed component that carries a stable `hx-target` id, plus the dashboard/chat/review-queue/witness surfaces.
- [ ] Contracts are id-anchored — no contract selector is `body`, `html`, `*`, or a bare element selector (lint in `contracts.test.ts`). Global color/font tokens remain allowed; blanket element styling is rejected unless a contract explicitly opts in.
- [ ] Each contract's anchor id and selectors are present in the rendered component (drift test green).

---

## Phase 5 — The contrast RULE ENGINE (wired into `make verify`)

**Goal:** Point 5. A codified engine that evaluates element **relationships** within a component and **fails a gate** on a violation — e.g. *a module whose component has a light background may not place light text on it.* It computes the WCAG contrast ratio from the resolved token luminances declared in the component's static hierarchy.

**Rule DSL / shape.** Relationships are declared as the `ColorPair` bg/fg bindings inside each `ComponentContract` (Phase 4). A *rule* is a predicate over a resolved pair:

```ts
// src/web/design/rules.ts
export interface ContrastRule {
  readonly id: string;                  // 'wcag-aa-text'
  readonly threshold: (text: 'normal'|'large'|'ui') => number;  // 4.5 | 3.0 | 3.0
  // evaluate resolves bg.fg tokens → hex → relative luminance → ratio, compares to threshold
  evaluate(pair: ResolvedPair): { ok: boolean; ratio: number; threshold: number };
}
export const WCAG_AA: ContrastRule = { /* L = 0.2126R+0.7152G+0.0722B (linearized); ratio=(L1+.05)/(L2+.05) */ };
```

- **Resolution:** the engine maps each `TokenRef` to a hex via `tokens.ts` (the *same* source the CSS build uses), linearizes sRGB, computes relative luminance, then the contrast ratio. Pure math, no DOM, deterministic, fast.
- **Relationship semantics:** a pair is a **within-component bg→fg adjacency**. The engine walks each contract tree; at every node it knows the *effective* background (nearest ancestor that set `bg`, falling through to the body default `neutral/50`) and the node's `fg`. That ancestor-resolved adjacency is the "relationship" being checked — a light card (`neutral/50`) declaring light text (`neutral/300`) fails; the page-default light body with `neutral/900` text passes.
- **Thresholds:** AA `4.5:1` normal text, `3:1` large text and `ui` (borders/icons/disabled). (AAA `7:1` is an open question for primary operator surfaces — see Open Questions.)

**Two checks, both blocking:**
1. **Soundness** — every declared `ColorPair` in every contract passes its rule. (Catches a contract author pairing tokens that don't meet contrast.)
2. **Conformance** — render each governed component; for each contracted `id` subtree, extract the *actual* Tailwind color classes from the emitted markup and assert they are a **subset of the contract's declared tokens** for that node. (Catches a component drifting from its contract — e.g. someone adds `text-stone-300` inside `#chat-thread` that the contract never blessed.) Conformance uses the same `renderToString` already proven in Phase 0/4 (components are pure given props).

**Files:**
- **New** `ops/scripts/check-design-contrast.ts` — loads `contracts/index.ts` + `rules.ts`, runs soundness + conformance, exits non-zero with a human-readable report (`component • selector • bg/fg • ratio X.X < threshold Y.Y`).
- **Edit** `Makefile` — add `design-check:` (`npx tsx ops/scripts/check-design-contrast.ts`) and insert into the gate: `verify: lint depcruise type-check test design-check build` (mirrors how `depcruise`/`check-release-evidence` are wired, `Makefile:57,78`).
- **New** `tests/unit/web/contrast-engine.test.ts` — unit-tests the luminance/ratio math against known WCAG reference pairs (black/white = 21:1; `stone-50`/`stone-900`; a deliberately failing `amber-50`/`amber-200`).

**Optional progressive-enhancement (JS LAW):** a *dev-only* in-browser overlay that flags low-contrast nodes may exist, but it MUST import `rules.ts`/`tokens.ts` (the same ruleset) and is never authoritative — the `make verify` gate is. Never required, never the source of truth.

**Exit criteria:**
- [ ] `make verify` runs `design-check` and **fails** on a seeded contrast violation (prove it: add a bad pair in a test fixture, confirm red, revert).
- [ ] Soundness + conformance both pass for all real contracts.
- [ ] Math validated against WCAG reference ratios.
- [ ] The pre-push hook (`.githooks/pre-push` → `make verify`) blocks a push that introduces a violation.

---

## Phase 6 — Restricted write-path (only one pathway may change CSS or rules)

**Goal:** Point 7. Only a specific governed pathway, with special access + guardrails + human-in-the-loop, may **add or modify CSS, tokens, or rules**. Agents not on that pathway cannot. This reuses the `views.tsx` structured-data→markup boundary and the review-queue HITL, and is consistent with reeve's rule *"constraints in DB/Signet; the agent is a planner, not an enforcer."*

**Two enforcement layers:**

1. **Static (code) — `ops/scripts/check-style-policy.ts`, wired into `make verify`.** The "restricted pathway" is the `src/web/design/**` directory. The gate fails the build if **any file outside `src/web/design/**`**:
   - contains an inline `<style>` block (allowed exceptions: `src/web/auth/routes.tsx`, the email files — explicitly listed),
   - contains a raw hex color in markup (`#rrggbb`),
   - references `cdn.tailwindcss.com` or any external CDN `<script>`/`<link>`,
   - constructs an interpolated color class (`bg-${…}`, `${x}-700`).

   So an agent editing, say, `tickets.tsx` **cannot** introduce CSS — it can only compose pre-approved tokens. Adding/altering CSS, tokens, or a rule requires touching `src/web/design/**`, which is the governed pathway.

2. **Runtime / authorship — reuse the existing boundary + HITL.** Agents emit **structured `ViewPayload` data** (`views.tsx:15-19`), never HTML/CSS; the governed `web` module owns markup. A *proposed change to a token or rule* is therefore not something an agent ships directly — it is a **proposal routed through the existing HITL** (`review-queue.tsx` / `witness-inbox.tsx`). The design-token/rule change is the "constraint"; the human approval is the gate; the agent is the planner. (Whether this uses the existing review-queue kind or a new `design.policy.change` witness kind is an Open Question.)

**Files:**
- **New** `ops/scripts/check-style-policy.ts` + `Makefile` wiring into `verify`.
- **New** `src/web/design/OWNERS` (or a `CODEOWNERS` entry) marking `src/web/design/**` as the governed pathway requiring human review.
- **Edit** `depcruiser` config — forbid any module importing a *raw* color/CSS source other than `design/` (re-uses GAP-F-010 machinery).

**Exit criteria:**
- [ ] `make verify` fails when a non-`design/` file adds inline `<style>`, raw hex, a CDN ref, or an interpolated color class (prove with a seeded diff).
- [ ] The two intentionally-separate surfaces (`auth/routes.tsx`, email files) are the *only* allow-listed exceptions, and the list is explicit in the script.
- [ ] A documented, single path (`src/web/design/**` + HITL approval) is the only way to add/modify a token, rule, or CSS.

---

## Phase 7 — Agent directives (prompt guidance for AI workers)

**Goal:** Point 6. Tell AI workers the rules *before* they write a violation the gate would reject.

**Files:**
- **Edit** `CLAUDE.md` — a new "**Styling (Design-System-as-Policy)**" hard-rules section:
  - All page chrome comes from `src/web/design/shell.tsx`. **Never** add a `<head>`, a `cdn.tailwindcss.com` tag, an htmx CDN tag, or an inline `<style>` to a page.
  - Use **only** palette tokens from `src/web/design/tokens.ts`. No `slate`/`blue`/`indigo`/raw hex.
  - To change a token, a rule, or any CSS, edit `src/web/design/**` and route the change through HITL. Nothing else may add CSS.
  - Preserve every `hx-target` id and form id verbatim — htmx depends on them.
  - A new component needs a contract in `src/web/design/contracts/` with bg/fg pairings that pass contrast; `make verify` will reject it otherwise.
  - A client-side validator/enhancement is allowed only if it imports the same `rules.ts`/`tokens.ts`; server rendering + the gate stay authoritative (JS LAW).
- **Edit** `docs/repo-structure.md` — document the `src/web/design/` namespace and the governed pathway (also fixes the stale tree — see Phase 8).
- **Optional** `REVIEW.md` — add a "design policy" checklist item (per the global REVIEW.md directive): new UI must carry a contract; no off-token colors; ids preserved.

**Exit criteria:**
- [ ] `CLAUDE.md` styling section merged and matches the enforced gates exactly (no aspirational rules the gate doesn't back).
- [ ] An AI worker following the directives produces gate-passing UI on the first try for a sample component.

---

## Phase 8 — CSP + SRI, scope the policy, finalize htmx, fix docs

**Goal:** Point 8. Lock the transport, draw the policy's boundaries explicitly, and correct the docs.

**CSP + SRI:**
- **Edit** `src/web/server.ts` — add a CSP-header middleware. Because Tailwind and htmx are now **same-origin** (`/assets/*`), the policy can be tight: `default-src 'self'`; `script-src 'self'`; `style-src 'self'` (the built `styles.css` is a same-origin file, so **no `unsafe-inline` for styles** — but note `class=` attributes are not inline styles and are unaffected); `img-src 'self' data:`; `connect-src 'self'`; `frame-ancestors 'none'`. The `application/ld+json` block in `profile.tsx:125` is data, not executable script, and is unaffected by `script-src`. **⚠ Coordinate — `server.ts` is live-edited; the middleware slots next to `requestLogMiddleware`/`scramReadonlyMiddleware`/`sessionMiddleware` at `server.ts:167-171`; see §Codex-coordination.**
- **SRI:** by self-hosting htmx + Tailwind we eliminate the third-party CDN attack surface entirely, so SRI on a remote CDN is moot. If any remote asset survives review, add `integrity=` + `crossorigin` in the shell. (Recommendation: **zero remote assets**, which is strictly better than SRI.)

**Scope the policy explicitly — three surfaces:**
| Surface | Governance | Notes |
|---|---|---|
| **Governed** (all Tailwind-utility pages) | Shell + tokens + contracts + contrast gate + CSP | The 23 pages; the bulk of `src/web/`. |
| **Auth pre-login pages** (`src/web/auth/routes.tsx` `layout()`) | Migrate onto the shell (preferred) **or** keep inline `<style>` but source its hex from `tokens.ts`. Allow-listed in `check-style-policy.ts` until migrated. | Currently hand-rolled hex (`routes.tsx:217-224`). Not a permanent separate surface — just un-migrated; folding it into the shell is low-risk (simple forms). |
| **Email HTML** (`marketing/beta-interest.ts:276-279`, `auth/invite-email.ts`, any Resend body) | **Separate by necessity.** Email clients strip `<head>`/`<link>` and unreliably honor `<style>`; CSS **must** be inlined. Governed by a **separate** `src/web/design/email-tokens.ts` palette (Georgia-serif brand) and a separate email-contrast check over inline hex. **Excluded** from the shared-stylesheet conformance check. | Cannot and should not be governed by the shared stylesheet. |

**Finalize htmx:** one pinned self-hosted version (Phase 2 chose it); confirm pages formerly on `@1.9.10` behave under the chosen version (see Risks — 1.9→2.0 is a real behavior delta).

**Fix stale docs:**
- **Edit** `docs/repo-structure.md:~136-140` — delete the nonexistent `src/web/render/{layout,chat-message,review-card,customer-profile}.tsx` tree and the `public/{styles.css, htmx.min.js}` lines; replace with the real `src/web/design/**` + `src/web/public/assets/**` layout.
- **Edit** `docs/tech-stack.md:~39-40` — replace "Tailwind via CDN for v0 (one `<link>` tag)… served from `public/htmx.min.js`" with the static-build + self-hosted-htmx + CSP reality.

**Exit criteria:**
- [ ] A CSP header is present on every governed response; pages render and htmx swaps still work under it (manual check on `/operator/chat` `#chat-thread`, `/operator/team` `#team-section`).
- [ ] **Zero** remote asset origins app-wide.
- [ ] The three surfaces are documented and the `check-style-policy.ts` allow-list matches exactly.
- [ ] `repo-structure.md` and `tech-stack.md` describe the actual asset story; a docs-lint/grep finds no reference to the nonexistent files.

---

## Risks

- **Visual regression across 23 pages (Phases 1-2).** The shell migration and CDN→build swap touch every page. *Mitigation:* Phase 0 golden snapshots + manual spot-checks on the four highest-traffic surfaces.
- **Tailwind static-build class parity.** The Play CDN JIT-generates whatever appears; a static build only emits classes its scanner finds. *Mitigation:* `content: ['src/web/**/*.tsx']` + a safelist for conditionally-assembled classes. **Verified low risk** — no interpolated color fragments exist; dynamic classes are full-literal conditionals. Still, ban interpolated color classes in `check-style-policy.ts` to keep it that way.
- **htmx 1.9 → 2.0 behavior delta.** 2.0 changed defaults (e.g. attribute inheritance, `htmx.config` flags). Seven pages currently pin 1.9.10. *Mitigation:* exercise each former-1.9 page's swaps after unifying; if a page truly needs 1.x semantics, fix it forward rather than re-fork the version.
- **CSP breaking a swap or the JSON-LD block.** A too-strict `script-src` could break an unforeseen inline. *Mitigation:* htmx/Tailwind are same-origin; JSON-LD is non-executable; roll CSP out in report-only mode first if needed, then enforce.
- **Contrast-conformance class extraction misses nested/dynamic markup.** The conformance check parses emitted classes; deeply conditional subtrees could under-report. *Mitigation:* render with prop fixtures that exercise each branch (the Phase-0 fixtures); treat un-extractable dynamic color classes as a hard error (they're already banned).
- **Gate adds build time to `verify`/pre-push.** Tailwind CLI + render-based conformance run on every push. *Mitigation:* keep the contrast math pure (fast); cache the Tailwind build; the conformance render reuses already-pure components.
- **`server.ts` merge conflict (live edit).** CSP middleware + `/assets/*` mount both land in a file another agent is editing. *Mitigation:* §Codex-coordination.

## Dependencies on other tracks

- **Module-registry track (per-module styling contributions).** When modules register UI fragments, **each module must ship a `ComponentContract`** (id-anchored hierarchy + token pairings) that `check-design-contrast.ts` validates, and may only contribute through the shell + token API. The contract registry (`src/web/design/contracts/index.ts`) is the integration point — design this track's registration to *require* a contract, so a module cannot register un-governed markup. **Interaction:** the restricted-write-path (Phase 6) must allow module-supplied contracts to live in the module's own dir while still being gate-checked — decide whether module contracts register into `contracts/index.ts` or are discovered.
- **Software-factory track (factory-produced UI).** Factory codegen must emit `ViewPayload` data + governed components only, and its output must pass `design-check` + `check-style-policy` **before merge**. The factory's templates inherit the `CLAUDE.md` agent directives (Phase 7). The factory **cannot** emit inline style/hex/CDN — the Phase-6 gate blocks it. **Sequencing:** the factory should not generate UI until Phases 4-6 exist, or it will produce un-contracted markup the gate then rejects in bulk.
- **Standards/uplift track (Tailwind-build toolchain).** Owns adding and pinning the Tailwind CLI dependency, the `make assets` build step, the `serveStatic` dependency, and the htmx self-host. **Hard sequencing dependency: Phase 2 cannot complete until uplift lands the build toolchain.** Coordinate the dependency pin so the design track doesn't introduce a second, conflicting Tailwind version.

## Codex-coordination

- **`src/web/server.ts` is being live-modified by another agent** (it is in the working-tree modified set right now). This plan needs two insertions there: (1) the `/assets/*` static-file mount (Phase 2) and (2) the CSP-header middleware (Phase 8), which slots alongside the existing `app.use('*', requestLogMiddleware/scramReadonlyMiddleware/sessionMiddleware)` chain at `server.ts:167-171`. **Do not edit `server.ts` for this track until the in-flight change is merged or its author has reserved the insertion points.** Hand the other agent the exact two diffs (mount + middleware) so they land in one coherent edit rather than a conflict. CSP ordering also interacts with the scram-readonly/session middleware ordering — confirm CSP runs early (header on every response, including 404s and the 503 scram path).
- The shared-shell mount has no server.ts footprint (it's a per-page wrapper), so Phase 1 is conflict-free; only Phases 2 and 8 touch `server.ts`.
- Coordinate the htmx version choice with anyone touching `chat.tsx`/`review-queue.tsx`/`tickets.tsx` (currently on `@2.0.3`) vs the `@1.9.10` pages, so the unify decision isn't reverted mid-flight.

## Open questions for Jeremy

1. **Tailwind v3 (JS `tailwind.config.ts`, tokens importable as data) vs v4 (CSS-first `@theme`)?** The rule engine reading tokens as TS data is simplest under v3. v4 would require parsing CSS for token values. Preference?
2. **htmx unify target:** standardize on **2.0.x** and drop 1.9.10 everywhere? Any page known to depend on 1.x behavior?
3. **Auth pre-login pages (`auth/routes.tsx`):** migrate onto the shell now (preferred, low-risk), or keep them as a deliberately minimal hand-rolled pre-auth surface (allow-listed)?
4. **Contrast threshold:** AA (`4.5:1`) site-wide, or **AAA (`7:1`)** for primary operator surfaces (dashboard/chat/review-queue), with the `3:1` large-text/UI exception?
5. **Outlier policy:** promote `sky`/`blue` to a first-class **`info`** token (it's already used 21×), or fold everything blue-ish into one and ban the rest?
6. **Rule-engine strength:** declared-contract checking only (fast, deterministic) vs additionally rendering every route in the gate (stronger, but couples the gate to DB-free render of all routes)? This plan proposes per-component `renderToString` conformance (pure components) as the middle path — acceptable?
7. **Marketing email brand:** keep the Georgia-serif palette as a deliberate, separate identity, or unify operator + marketing visual language over time?
8. **Design-policy HITL channel:** route token/rule changes through the existing **review-queue** kind, or mint a new **`design.policy.change`** witness kind in `witness-inbox`?
