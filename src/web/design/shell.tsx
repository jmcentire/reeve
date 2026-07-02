// src/web/design/shell.tsx — the single <html>/<head>/<body> home for
// Reeve's governed web surface (design-system plan 05, Phase 1).
//
// Before this file, every server-rendered page declared its own
// <html><head><body> and pulled the Tailwind Play CDN + an htmx CDN tag —
// ~28 duplicated <head> blocks across src/web. This Shell collapses them
// into ONE place so a built stylesheet, CSP-friendly asset references, and a
// single htmx tag can eventually live here (Phase 2+).
//
// PHASE 1 IS A ZERO-PIXEL REFACTOR. Two things are deliberately preserved,
// not unified, in this slice:
//   1. The Tailwind Play CDN <script> stays in the shell (Phase 2 swaps it
//      for a built same-origin stylesheet). So Phase 1 is purely "collapse
//      the duplicated <head> blocks into one Shell" with equivalent output.
//   2. Each page keeps its OWN htmx version via the `htmx` prop — pages on
//      htmx@1.9.10 stay on 1.9.10, @2.0.3 stay on 2.0.3, and pages that ship
//      no htmx pass `htmx={false}`. Phase 2 unifies the version; not here.
//
// Pages that currently render UNSTYLED (error/fragment components that load
// no Tailwind — e.g. some 404/403/429/503 pages) are intentionally NOT routed
// through this Shell: doing so would ADD Tailwind and restyle them, which a
// zero-pixel refactor must not do. They stay as raw <html> until a later,
// deliberate (visual) pass. The pre-auth surface (src/web/auth/routes.tsx)
// and email HTML are governed separately by design.

import type { Child, FC } from 'hono/jsx';

/** The htmx CDN versions currently in use across the web surface. */
export type HtmxVersion = '1.9.10' | '2.0.3';

export interface ShellProps {
  /** The <title> text for this page. */
  readonly title: string;
  /**
   * Which htmx CDN version to load, or `false` for no htmx tag. Callers pass
   * their page's CURRENT version so output stays behavior-identical; the
   * default is only a fallback for pages that don't specify one.
   */
  readonly htmx?: false | HtmxVersion;
  /**
   * The <body> class. Defaults to the site-wide neutral surface. Pages that
   * diverge (e.g. chat uses `antialiased` without `font-sans`) pass their own.
   */
  readonly bodyClass?: string;
  /**
   * Per-page <head> extras that are not part of the standard chrome —
   * canonical link, Open Graph / Twitter meta, JSON-LD, robots, description.
   */
  // A rendered element/fragment (JSX.Element = HtmlEscapedString | Promise<…>),
  // which is assignable to Child — so Child is the correct, import-light type.
  readonly head?: Child;
  readonly children?: Child;
}

const DEFAULT_BODY_CLASS = 'bg-stone-50 text-stone-900 font-sans';
const DEFAULT_HTMX: HtmxVersion = '2.0.3';

export const Shell: FC<ShellProps> = (p) => {
  const htmxVersion = p.htmx === false ? undefined : (p.htmx ?? DEFAULT_HTMX);
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{p.title}</title>
        {/* Phase-1 temporary: the Tailwind Play CDN. A later phase replaces
            this with the built same-origin stylesheet below as pages migrate. */}
        <script src="https://cdn.tailwindcss.com" />
        {/* Zen-Garden foundation (plan 05, Phase 0): the built, same-origin
            component stylesheet (:root color/font tokens + component CSS). It
            COEXISTS with Tailwind — its `.rv-*` rules match only library
            components, so it is zero-pixel for the current utility pages. */}
        <link rel="stylesheet" href="/assets/design.css" />
        {htmxVersion ? <script src={`https://unpkg.com/htmx.org@${htmxVersion}`} /> : null}
        {p.head}
      </head>
      <body class={p.bodyClass ?? DEFAULT_BODY_CLASS}>{p.children}</body>
    </html>
  );
};
