// src/web/design/components/types.ts — the shared shape for a Zen-Garden
// library component's DESIGN half (plan 05, Phase 0).
//
// A library component is two co-located things:
//   1. STRUCTURE — a semantic, accessible server-rendered Hono JSX component
//      whose root carries a STABLE ANCHOR class/id (e.g. `.rv-button`). Markup
//      never carries design (no utility classes, no inline style, no raw hex).
//   2. DESIGN — a `ComponentStyle`: the CSS3 anchored to that class/id, authored
//      with ONLY `var(--color-*)` / `var(--font-*)` tokens (the emitter folds it
//      into the single built `design.css`), plus the bg/fg token pairs it
//      declares so the WCAG contrast gate can prove them AA-sound.
//
// This module is pure design/: it imports only a design-layer TYPE (ColorPair)
// and no component, so the emitter and the registry can depend on it without a
// cycle.

import type { ColorPair } from '../rules.js';

export interface ComponentStyle {
  /** The component's anchor class (without a leading '.'), e.g. 'rv-button'. */
  readonly id: string;
  /**
   * The component CSS3, anchored to `.<id>` (+ its descendants / data-attrs).
   * Token-only: every color is a `var(--color-*)`, every family a `var(--font-*)`;
   * NO raw hex (enforced by emit-css.test + check-style-policy).
   */
  readonly css: string;
  /**
   * The bg/fg token pairs this component's CSS applies at rest. Every pair MUST
   * pass the WCAG AA contrast gate (components.test asserts it) — the same
   * `rules.ts` engine the contract gate uses.
   */
  readonly colorPairs: readonly ColorPair[];
}
