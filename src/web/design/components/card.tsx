// src/web/design/components/card.tsx — the Card primitive (plan 05, Phase 0).
//
// STRUCTURE: a <section> landmark with an optional heading + body. The optional
// `title` renders a real <h2> so the card participates in the document outline.
// DESIGN: `.rv-card` + BEM-ish descendants, token-only. Elevation is expressed
// with a token border, not a raw-hex shadow, so the component stays 100% tokens.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface CardProps {
  /** Optional heading rendered as an <h2>. Omit for a bare surface. */
  readonly title?: string;
  readonly children?: Child;
}

export const Card: FC<CardProps> = ({ title, children }) => (
  <section class="rv-card">
    {title !== undefined ? <h2 class="rv-card__header">{title}</h2> : null}
    <div class="rv-card__body">{children}</div>
  </section>
);

export const cardStyle: ComponentStyle = {
  id: 'rv-card',
  css: `.rv-card {
  background: var(--color-white);
  color: var(--color-slate-900);
  border: var(--border-width) solid var(--color-slate-200);
  border-radius: var(--radius-lg);
  padding: var(--space-4);
  font-family: var(--font-body);
}
.rv-card__header {
  margin: 0;
  font-family: var(--font-display);
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-snug);
  color: var(--color-slate-900);
}
.rv-card__body {
  margin-top: var(--space-2);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-slate-700);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 700 } },
  ],
};
