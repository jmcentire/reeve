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
  gap: 0.25rem;
  font-family: var(--font-sans);
}
.rv-field__label {
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--color-neutral-700);
}
.rv-field__required {
  color: var(--color-danger-700);
}
.rv-field__input {
  border: 1px solid var(--color-neutral-300);
  border-radius: 0.375rem;
  padding: 0.375rem 0.5rem;
  font-family: var(--font-sans);
  font-size: 0.875rem;
  color: var(--color-neutral-900);
  background: var(--color-white);
}
.rv-field__input:focus-visible {
  outline: 2px solid var(--color-info-600);
  outline-offset: 1px;
  border-color: var(--color-info-600);
}
.rv-field__input[aria-invalid="true"] {
  border-color: var(--color-danger-700);
}
.rv-field__error {
  margin: 0;
  font-size: 0.75rem;
  color: var(--color-danger-700);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'neutral', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'neutral', shade: 700 } },
    { bg: { base: 'white' }, fg: { role: 'danger', shade: 700 } },
  ],
};
