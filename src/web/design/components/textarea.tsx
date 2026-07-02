// src/web/design/components/textarea.tsx — the Textarea control
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a real <label for> bound to a native <textarea id>. The initial
// value is the element's server-rendered text content (works with JS disabled).
// On error: aria-invalid + aria-describedby -> a role="alert" node, mirroring
// FormField. DESIGN: `.rv-textarea`, token-only.

import type { FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface TextareaProps {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly value?: string;
  readonly rows?: number;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly error?: string;
}

export const Textarea: FC<TextareaProps> = ({
  id,
  name,
  label,
  value,
  rows = 4,
  placeholder,
  required,
  error,
}) => {
  const errorId = `${id}-error`;
  return (
    <div class="rv-textarea">
      <label class="rv-textarea__label" for={id}>
        {label}
        {required ? (
          <span class="rv-textarea__required" aria-hidden="true">
            {' *'}
          </span>
        ) : null}
      </label>
      <textarea
        class="rv-textarea__control"
        id={id}
        name={name}
        rows={rows}
        placeholder={placeholder}
        required={required}
        aria-required={required ? 'true' : undefined}
        aria-invalid={error !== undefined ? 'true' : undefined}
        aria-describedby={error !== undefined ? errorId : undefined}
      >
        {value ?? ''}
      </textarea>
      {error !== undefined ? (
        <p class="rv-textarea__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
};

export const textareaStyle: ComponentStyle = {
  id: 'rv-textarea',
  css: `.rv-textarea {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-family: var(--font-body);
}
.rv-textarea__label {
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  color: var(--color-slate-700);
}
.rv-textarea__required {
  color: var(--color-danger-700);
}
.rv-textarea__control {
  min-height: var(--space-12);
  resize: vertical;
  border: var(--border-width) solid var(--color-slate-300);
  border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-3);
  font-family: var(--font-body);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-slate-900);
  background: var(--color-white);
}
.rv-textarea__control:focus-visible {
  outline: var(--focus-ring-width) solid var(--color-brand-600);
  outline-offset: 1px;
  border-color: var(--color-brand-600);
}
.rv-textarea__control[aria-invalid="true"] {
  border-color: var(--color-danger-700);
}
.rv-textarea__error {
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
