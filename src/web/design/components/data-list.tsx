// src/web/design/components/data-list.tsx — the DataList primitive
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a real <dl> definition list — the correct element for an
// identity / key-value panel (customer facts, action metadata). Each pair is a
// <dt> term + <dd> value. Values that are a precise RECORD (ids, amounts,
// phone/email, audit-chain hashes) render in the mono face via `mono` (data,
// not design) — reeve is a verifiable ledger and the mono signals "exact".
// DESIGN: `.rv-data-list` grid, token-only. No JavaScript required.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface DataListEntry {
  readonly term: string;
  readonly value: Child;
  /** Render the value in the mono face — for ids / amounts / hashes. */
  readonly mono?: boolean;
}

export interface DataListProps {
  readonly entries: readonly DataListEntry[];
}

export const DataList: FC<DataListProps> = ({ entries }) => (
  <dl class="rv-data-list">
    {entries.map((entry) => (
      <div class="rv-data-list__row" key={entry.term}>
        <dt class="rv-data-list__term">{entry.term}</dt>
        <dd class="rv-data-list__value" data-mono={entry.mono ? 'true' : undefined}>
          {entry.value}
        </dd>
      </div>
    ))}
  </dl>
);

export const dataListStyle: ComponentStyle = {
  id: 'rv-data-list',
  css: `.rv-data-list {
  margin: 0;
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: var(--space-1) var(--space-4);
  font-family: var(--font-body);
}
.rv-data-list__row {
  display: contents;
}
.rv-data-list__term {
  margin: 0;
  align-self: baseline;
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-slate-600);
}
.rv-data-list__value {
  margin: 0;
  align-self: baseline;
  font-size: var(--text-sm);
  color: var(--color-slate-900);
}
.rv-data-list__value[data-mono="true"] {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  letter-spacing: 0;
  color: var(--color-slate-800);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 600 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 800 } },
  ],
};
