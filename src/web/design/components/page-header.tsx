// src/web/design/components/page-header.tsx — the PageHeader landmark
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a real <header> landmark carrying the brand wordmark, the page
// <h1> + optional context line, and the operator's identity — their role and
// the "hat" they are currently wearing (operations / finance / …). An optional
// primary <nav> composes below. Markup carries meaning only.
// DESIGN: `.rv-page-header`, token-only; brand teal is used sparingly (the
// wordmark + the hat chip), everything else the calm slate neutral.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface PageHeaderProps {
  /** The brand wordmark, e.g. 'Reeve'. */
  readonly brand: string;
  readonly title: string;
  /** Optional context line under the title (tenant, breadcrumb summary). */
  readonly context?: string;
  /** The operator's role, e.g. 'Owner'. */
  readonly role?: string;
  /** The "hat" the operator is currently wearing, e.g. 'Operations'. */
  readonly hat?: string;
  /** Optional primary navigation (compose a <Nav>). */
  readonly nav?: Child;
}

export const PageHeader: FC<PageHeaderProps> = ({ brand, title, context, role, hat, nav }) => (
  <header class="rv-page-header">
    <div class="rv-page-header__bar">
      <div class="rv-page-header__identity">
        <span class="rv-page-header__brand">{brand}</span>
        <div class="rv-page-header__titles">
          <h1 class="rv-page-header__title">{title}</h1>
          {context !== undefined ? <p class="rv-page-header__context">{context}</p> : null}
        </div>
      </div>
      {role !== undefined || hat !== undefined ? (
        <div class="rv-page-header__role">
          {role !== undefined ? <span class="rv-page-header__role-name">{role}</span> : null}
          {hat !== undefined ? <span class="rv-page-header__hat">{hat}</span> : null}
        </div>
      ) : null}
    </div>
    {nav !== undefined ? (
      <nav class="rv-page-header__nav" aria-label="Primary">
        {nav}
      </nav>
    ) : null}
  </header>
);

export const pageHeaderStyle: ComponentStyle = {
  id: 'rv-page-header',
  css: `.rv-page-header {
  background: var(--color-white);
  border-bottom: var(--border-width) solid var(--color-slate-200);
  font-family: var(--font-body);
}
.rv-page-header__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-6);
}
.rv-page-header__identity {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  min-width: 0;
}
.rv-page-header__brand {
  font-family: var(--font-display);
  font-size: var(--text-lg);
  font-weight: var(--weight-bold);
  letter-spacing: -0.01em;
  color: var(--color-brand-700);
}
.rv-page-header__titles {
  min-width: 0;
}
.rv-page-header__title {
  margin: 0;
  font-family: var(--font-display);
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
  color: var(--color-slate-900);
}
.rv-page-header__context {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
  color: var(--color-slate-600);
}
.rv-page-header__role {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-shrink: 0;
}
.rv-page-header__role-name {
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-slate-700);
}
.rv-page-header__hat {
  display: inline-flex;
  align-items: center;
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--color-brand-50);
  color: var(--color-brand-800);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
}
.rv-page-header__nav {
  padding: 0 var(--space-6) var(--space-2);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'brand', shade: 700 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 600 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 700 } },
    { bg: { role: 'brand', shade: 50 }, fg: { role: 'brand', shade: 800 } },
  ],
};
