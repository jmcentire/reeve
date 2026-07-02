// src/web/design/components/nav.tsx — the primary Nav primitive
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a real <nav> landmark wrapping a <ul> of <a> links — plain
// server-rendered anchors that work with NO JavaScript. The active link is
// marked with `aria-current="page"` (meaning, announced by assistive tech), and
// the CSS keys the brand-tinted active treatment off that attribute (design).
// DESIGN: `.rv-nav`, token-only.

import type { FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface NavItem {
  readonly label: string;
  readonly href: string;
  /** Marks the current page (renders aria-current="page"). */
  readonly current?: boolean;
}

export interface NavProps {
  readonly items: readonly NavItem[];
  /** Accessible name for the landmark. Defaults to 'Primary'. */
  readonly label?: string;
}

export const Nav: FC<NavProps> = ({ items, label = 'Primary' }) => (
  <nav class="rv-nav" aria-label={label}>
    <ul class="rv-nav__list">
      {items.map((item) => (
        <li class="rv-nav__item" key={item.href}>
          <a class="rv-nav__link" href={item.href} aria-current={item.current ? 'page' : undefined}>
            {item.label}
          </a>
        </li>
      ))}
    </ul>
  </nav>
);

export const navStyle: ComponentStyle = {
  id: 'rv-nav',
  css: `.rv-nav {
  font-family: var(--font-body);
}
.rv-nav__list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}
.rv-nav__item {
  margin: 0;
}
.rv-nav__link {
  display: inline-flex;
  align-items: center;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-slate-600);
  text-decoration: none;
}
.rv-nav__link:hover {
  background: var(--color-slate-100);
  color: var(--color-slate-900);
}
.rv-nav__link[aria-current="page"] {
  background: var(--color-brand-50);
  color: var(--color-brand-800);
}
.rv-nav__link:focus-visible {
  outline: var(--focus-ring-width) solid var(--color-brand-600);
  outline-offset: 2px;
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 600 } },
    { bg: { role: 'slate', shade: 100 }, fg: { role: 'slate', shade: 900 } },
    { bg: { role: 'brand', shade: 50 }, fg: { role: 'brand', shade: 800 } },
  ],
};
