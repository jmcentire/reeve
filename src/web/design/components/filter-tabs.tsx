// src/web/design/components/filter-tabs.tsx — the FilterTabs primitive
// (Dispatch language, Phase-1 Slice 1). The tickets status filter.
//
// STRUCTURE: a <nav> of real <a> links (each a distinct URL — e.g.
// ?status=open) so filtering works with NO JavaScript: it is navigation, not a
// widget. The active filter is marked `aria-current="true"` (meaning), and an
// optional count renders in the mono face. DESIGN: `.rv-filter-tabs`,
// token-only — an underline tab keyed off aria-current.

import type { FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface FilterTab {
  readonly label: string;
  readonly href: string;
  readonly current?: boolean;
  readonly count?: number;
}

export interface FilterTabsProps {
  readonly tabs: readonly FilterTab[];
  /** Accessible name for the filter landmark. Defaults to 'Filter'. */
  readonly label?: string;
}

export const FilterTabs: FC<FilterTabsProps> = ({ tabs, label = 'Filter' }) => (
  <nav class="rv-filter-tabs" aria-label={label}>
    <ul class="rv-filter-tabs__list">
      {tabs.map((tab) => (
        <li class="rv-filter-tabs__item" key={tab.href}>
          <a
            class="rv-filter-tabs__tab"
            href={tab.href}
            aria-current={tab.current ? 'true' : undefined}
          >
            <span class="rv-filter-tabs__label">{tab.label}</span>
            {tab.count !== undefined ? (
              <span class="rv-filter-tabs__count">{tab.count}</span>
            ) : null}
          </a>
        </li>
      ))}
    </ul>
  </nav>
);

export const filterTabsStyle: ComponentStyle = {
  id: 'rv-filter-tabs',
  css: `.rv-filter-tabs {
  font-family: var(--font-body);
  border-bottom: var(--border-width) solid var(--color-slate-200);
}
.rv-filter-tabs__list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}
.rv-filter-tabs__item {
  margin: 0;
}
.rv-filter-tabs__tab {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  margin-bottom: calc(-1 * var(--border-width));
  border-bottom: var(--edge-width) solid transparent;
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-slate-600);
  text-decoration: none;
}
.rv-filter-tabs__tab:hover {
  color: var(--color-slate-900);
}
.rv-filter-tabs__tab[aria-current="true"] {
  color: var(--color-brand-700);
  border-bottom-color: var(--color-brand-600);
}
.rv-filter-tabs__tab:focus-visible {
  outline: var(--focus-ring-width) solid var(--color-brand-600);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.rv-filter-tabs__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--space-5);
  padding: 0 var(--space-1);
  border-radius: var(--radius-pill);
  background: var(--color-slate-100);
  color: var(--color-slate-700);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 600 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'brand', shade: 700 } },
    { bg: { role: 'slate', shade: 100 }, fg: { role: 'slate', shade: 700 } },
  ],
};
