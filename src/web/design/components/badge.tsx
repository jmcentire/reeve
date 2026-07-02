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

export type BadgeTone = 'neutral' | 'positive' | 'warning' | 'danger' | 'info';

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
  padding: 0.125rem 0.5rem;
  border-radius: 9999px;
  font-family: var(--font-sans);
  font-size: 0.75rem;
  font-weight: 500;
  line-height: 1rem;
}
.rv-badge[data-tone="neutral"] {
  background: var(--color-neutral-100);
  color: var(--color-neutral-700);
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
  background: var(--color-info-100);
  color: var(--color-info-800);
}`,
  colorPairs: [
    { bg: { role: 'neutral', shade: 100 }, fg: { role: 'neutral', shade: 700 } },
    { bg: { role: 'positive', shade: 100 }, fg: { role: 'positive', shade: 800 } },
    { bg: { role: 'warning', shade: 100 }, fg: { role: 'warning', shade: 900 } },
    { bg: { role: 'danger', shade: 100 }, fg: { role: 'danger', shade: 800 } },
    { bg: { role: 'info', shade: 100 }, fg: { role: 'info', shade: 800 } },
  ],
};
