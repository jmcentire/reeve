// src/web/design/components/form-field.tsx — the FormField primitive
// (plan 05, Phase 0).
//
// STRUCTURE (accessible by construction):
//   - a real <label for={id}> bound to the <input id={id}>, so clicking the
//     label focuses the field and a screen reader announces the name;
//   - `aria-required` when required; a visual `*` marked aria-hidden so the
//     requirement is announced once (via aria-required), not twice;
//   - on error: `aria-invalid="true"` + `aria-describedby` pointing at the
//     error node, and the error <p> carries role="alert" so assistive tech
//     announces it. All server-rendered — no JavaScript required.
// DESIGN: `.rv-field` + descendants, token-only.

import type { FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface FormFieldProps {
  /** Stable id, used for the label<->input binding and the error's aria wiring. */
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly type?: string;
  readonly value?: string;
  readonly required?: boolean;
  readonly error?: string;
}

export const FormField: FC<FormFieldProps> = ({
  id,
  name,
  label,
  type = 'text',
  value,
  required,
  error,
}) => {
  const errorId = `${id}-error`;
  return (
    <div class="rv-field">
      <label class="rv-field__label" for={id}>
        {label}
        {required ? (
          <span class="rv-field__required" aria-hidden="true">
            {' *'}
          </span>
        ) : null}
      </label>
      <input
        class="rv-field__input"
        id={id}
        name={name}
        type={type}
        value={value ?? ''}
        aria-required={required ? 'true' : undefined}
        aria-invalid={error !== undefined ? 'true' : undefined}
        aria-describedby={error !== undefined ? errorId : undefined}
      />
      {error !== undefined ? (
        <p class="rv-field__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
};

export const formFieldStyle: ComponentStyle = {
  id: 'rv-field',
  css: `.rv-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-family: var(--font-body);
}
.rv-field__label {
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-slate-700);
}
.rv-field__required {
  color: var(--color-danger-700);
}
.rv-field__input {
  border: var(--border-width) solid var(--color-slate-300);
  border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-3);
  font-family: var(--font-body);
  font-size: var(--text-sm);
  color: var(--color-slate-900);
  background: var(--color-white);
}
.rv-field__input:focus-visible {
  outline: var(--focus-ring-width) solid var(--color-brand-600);
  outline-offset: 1px;
  border-color: var(--color-brand-600);
}
.rv-field__input[aria-invalid="true"] {
  border-color: var(--color-danger-700);
}
.rv-field__error {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-danger-700);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 700 } },
    { bg: { base: 'white' }, fg: { role: 'danger', shade: 700 } },
  ],
};
