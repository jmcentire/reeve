// src/web/design/components/table.tsx — the Table primitive
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a real <table> with <caption>/<thead>/<tbody> and <th scope="col">
// headers — the correct, accessible element for tabular ops data (team roster,
// tickets). Numeric columns render their VALUES in the mono face (data, not
// design) — precise records. When there are no rows, a single spanning cell
// carries a plain empty message. No JavaScript required.
// DESIGN: `.rv-table`, token-only.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface TableColumn {
  readonly key: string;
  readonly label: string;
  /** Right-align + mono the values in this column (ids, amounts, counts). */
  readonly numeric?: boolean;
}

export interface TableRow {
  /** Stable react-style key for this row. */
  readonly key: string;
  /** column.key -> cell content. */
  readonly cells: Readonly<Record<string, Child>>;
}

export interface TableProps {
  readonly columns: readonly TableColumn[];
  readonly rows: readonly TableRow[];
  readonly caption?: string;
  /** Shown as a single spanning cell when there are no rows. */
  readonly emptyLabel?: string;
}

export const Table: FC<TableProps> = ({
  columns,
  rows,
  caption,
  emptyLabel = 'Nothing here yet.',
}) => (
  <table class="rv-table">
    {caption !== undefined ? <caption class="rv-table__caption">{caption}</caption> : null}
    <thead class="rv-table__head">
      <tr>
        {columns.map((column) => (
          <th
            class="rv-table__th"
            scope="col"
            data-numeric={column.numeric ? 'true' : undefined}
            key={column.key}
          >
            {column.label}
          </th>
        ))}
      </tr>
    </thead>
    <tbody class="rv-table__body">
      {rows.length === 0 ? (
        <tr>
          <td class="rv-table__empty" colSpan={columns.length}>
            {emptyLabel}
          </td>
        </tr>
      ) : (
        rows.map((row) => (
          <tr class="rv-table__row" key={row.key}>
            {columns.map((column) => (
              <td
                class="rv-table__td"
                data-numeric={column.numeric ? 'true' : undefined}
                key={column.key}
              >
                {row.cells[column.key]}
              </td>
            ))}
          </tr>
        ))
      )}
    </tbody>
  </table>
);

export const tableStyle: ComponentStyle = {
  id: 'rv-table',
  css: `.rv-table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--font-body);
  font-size: var(--text-sm);
  color: var(--color-slate-900);
}
.rv-table__caption {
  text-align: left;
  margin-bottom: var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-slate-600);
}
.rv-table__th {
  text-align: left;
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-slate-500);
  border-bottom: var(--border-width) solid var(--color-slate-200);
}
.rv-table__td {
  padding: var(--space-3);
  vertical-align: baseline;
  color: var(--color-slate-800);
  border-bottom: var(--border-width) solid var(--color-slate-100);
}
.rv-table__th[data-numeric="true"] {
  text-align: right;
}
.rv-table__td[data-numeric="true"] {
  text-align: right;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}
.rv-table__row:hover .rv-table__td {
  background: var(--color-slate-50);
}
.rv-table__empty {
  padding: var(--space-6) var(--space-3);
  text-align: center;
  color: var(--color-slate-500);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 500 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 800 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 600 } },
  ],
};
