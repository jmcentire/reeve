// src/web/design/components/select.tsx — the Select control
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a real <label for> bound to a native <select id> — the accessible,
// no-JS control. The pre-selected option is chosen server-side via the
// `selected` attribute (works with JavaScript disabled). On error:
// aria-invalid + aria-describedby -> a role="alert" node, mirroring FormField.
// The native disclosure arrow is kept (no `appearance: none`) so the control
// stays fully usable and needs no icon asset.
// DESIGN: `.rv-select`, token-only.

import type { FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface SelectOption {
  readonly value: string;
  readonly label: string;
}

export interface SelectProps {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly options: readonly SelectOption[];
  readonly value?: string;
  readonly required?: boolean;
  readonly error?: string;
}

export const Select: FC<SelectProps> = ({ id, name, label, options, value, required, error }) => {
  const errorId = `${id}-error`;
  return (
    <div class="rv-select">
      <label class="rv-select__label" for={id}>
        {label}
        {required ? (
          <span class="rv-select__required" aria-hidden="true">
            {' *'}
          </span>
        ) : null}
      </label>
      <select
        class="rv-select__control"
        id={id}
        name={name}
        required={required}
        aria-required={required ? 'true' : undefined}
        aria-invalid={error !== undefined ? 'true' : undefined}
        aria-describedby={error !== undefined ? errorId : undefined}
      >
        {options.map((option) => (
          <option value={option.value} selected={option.value === value} key={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {error !== undefined ? (
        <p class="rv-select__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
};

export const selectStyle: ComponentStyle = {
  id: 'rv-select',
  css: `.rv-select {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-family: var(--font-body);
}
.rv-select__label {
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-slate-700);
}
.rv-select__required {
  color: var(--color-danger-700);
}
.rv-select__control {
  border: var(--border-width) solid var(--color-slate-300);
  border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-3);
  font-family: var(--font-body);
  font-size: var(--text-sm);
  color: var(--color-slate-900);
  background: var(--color-white);
}
.rv-select__control:focus-visible {
  outline: var(--focus-ring-width) solid var(--color-brand-600);
  outline-offset: 1px;
  border-color: var(--color-brand-600);
}
.rv-select__control[aria-invalid="true"] {
  border-color: var(--color-danger-700);
}
.rv-select__error {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-danger-700);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 700 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'danger', shade: 700 } },
  ],
};
