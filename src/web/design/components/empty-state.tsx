// src/web/design/components/empty-state.tsx — the EmptyState primitive
// (Dispatch language, Phase-1 Slice 1). The consistent "nothing here yet — do
// X" pattern.
//
// STRUCTURE: a <div> with a short title line, a plain-language body, and an
// optional action slot (compose a Button or a link). The copy is written from
// the operator's side — direction, not mood: an empty screen invites the next
// action. No JavaScript required.
// DESIGN: `.rv-empty-state`, token-only — a dashed slate frame, centered.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface EmptyStateProps {
  readonly title: string;
  readonly description: string;
  /** Optional next-step affordance (a Button or link). */
  readonly action?: Child;
}

export const EmptyState: FC<EmptyStateProps> = ({ title, description, action }) => (
  <div class="rv-empty-state">
    <p class="rv-empty-state__title">{title}</p>
    <p class="rv-empty-state__body">{description}</p>
    {action !== undefined ? <div class="rv-empty-state__action">{action}</div> : null}
  </div>
);

export const emptyStateStyle: ComponentStyle = {
  id: 'rv-empty-state',
  css: `.rv-empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-10) var(--space-6);
  text-align: center;
  background: var(--color-white);
  border: var(--border-width) dashed var(--color-slate-300);
  border-radius: var(--radius-lg);
  font-family: var(--font-body);
}
.rv-empty-state__title {
  margin: 0;
  font-family: var(--font-display);
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  color: var(--color-slate-900);
}
.rv-empty-state__body {
  margin: 0;
  max-width: 42ch;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-slate-600);
}
.rv-empty-state__action {
  margin-top: var(--space-2);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 600 } },
  ],
};
