// src/web/design/components/badge.tsx — the Badge primitive (plan 05, Phase 0).
//
// STRUCTURE: an inline <span> whose semantic TONE is carried on `data-tone`
// (data, not design). The tone maps to a light-surface / dark-ink pairing of
// the same semantic role — the same family the operator UI already uses for
// review-class and status chips.
// DESIGN: `.rv-badge` + per-tone data-attr rules, token-only. Each tone's
// bg/fg pair passes WCAG AA (proven in components.test).

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export type BadgeTone = 'neutral' | 'positive' | 'warning' | 'danger' | 'info' | 'brand';

export interface BadgeProps {
  readonly tone?: BadgeTone;
  readonly children?: Child;
}

export const Badge: FC<BadgeProps> = ({ tone = 'neutral', children }) => (
  <span class="rv-badge" data-tone={tone}>
    {children}
  </span>
);

export const badgeStyle: ComponentStyle = {
  id: 'rv-badge',
  css: `.rv-badge {
  display: inline-flex;
  align-items: center;
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-pill);
  font-family: var(--font-body);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  line-height: var(--leading-tight);
  letter-spacing: 0.01em;
}
.rv-badge[data-tone="neutral"] {
  background: var(--color-slate-100);
  color: var(--color-slate-700);
}
.rv-badge[data-tone="positive"] {
  background: var(--color-positive-100);
  color: var(--color-positive-800);
}
.rv-badge[data-tone="warning"] {
  background: var(--color-warning-100);
  color: var(--color-warning-900);
}
.rv-badge[data-tone="danger"] {
  background: var(--color-danger-100);
  color: var(--color-danger-800);
}
.rv-badge[data-tone="info"] {
  background: var(--color-steel-100);
  color: var(--color-steel-800);
}
.rv-badge[data-tone="brand"] {
  background: var(--color-brand-100);
  color: var(--color-brand-800);
}`,
  colorPairs: [
    { bg: { role: 'slate', shade: 100 }, fg: { role: 'slate', shade: 700 } },
    { bg: { role: 'positive', shade: 100 }, fg: { role: 'positive', shade: 800 } },
    { bg: { role: 'warning', shade: 100 }, fg: { role: 'warning', shade: 900 } },
    { bg: { role: 'danger', shade: 100 }, fg: { role: 'danger', shade: 800 } },
    { bg: { role: 'steel', shade: 100 }, fg: { role: 'steel', shade: 800 } },
    { bg: { role: 'brand', shade: 100 }, fg: { role: 'brand', shade: 800 } },
  ],
};
