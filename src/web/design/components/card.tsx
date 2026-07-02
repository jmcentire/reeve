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
  color: var(--color-neutral-900);
  border: 1px solid var(--color-neutral-200);
  border-radius: 0.5rem;
  padding: 1rem;
  font-family: var(--font-sans);
}
.rv-card__header {
  margin: 0;
  font-size: 1rem;
  font-weight: 600;
  color: var(--color-neutral-900);
}
.rv-card__body {
  margin-top: 0.5rem;
  font-size: 0.875rem;
  color: var(--color-neutral-700);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'neutral', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'neutral', shade: 700 } },
  ],
};
