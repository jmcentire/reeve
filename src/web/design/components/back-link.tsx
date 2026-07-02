// src/web/design/components/back-link.tsx — the BackLink primitive
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a real <a> — a back affordance is navigation, not a button, so it
// is a link that works with NO JavaScript. The leading arrow is decorative and
// marked aria-hidden so the label alone is announced.
// DESIGN: `.rv-back-link`, token-only.

import type { FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface BackLinkProps {
  readonly href: string;
  readonly label: string;
}

export const BackLink: FC<BackLinkProps> = ({ href, label }) => (
  <a class="rv-back-link" href={href}>
    <span class="rv-back-link__arrow" aria-hidden="true">
      {'←'}
    </span>
    {label}
  </a>
);

export const backLinkStyle: ComponentStyle = {
  id: 'rv-back-link',
  css: `.rv-back-link {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  font-family: var(--font-body);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-slate-600);
  text-decoration: none;
}
.rv-back-link:hover {
  color: var(--color-slate-900);
  text-decoration: underline;
}
.rv-back-link:focus-visible {
  outline: var(--focus-ring-width) solid var(--color-brand-600);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.rv-back-link__arrow {
  font-size: var(--text-base);
  line-height: 1;
}`,
  colorPairs: [{ bg: { base: 'white' }, fg: { role: 'slate', shade: 600 } }],
};
