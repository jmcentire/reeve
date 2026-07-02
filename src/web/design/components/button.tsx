// src/web/design/components/button.tsx — the Button primitive (plan 05, Phase 0).
//
// STRUCTURE: a real <button> (never a styled <div>), variant carried on a
// `data-variant` attribute (data, not design) so the CSS — not the markup —
// decides the look. No JavaScript is required to render or to use it.
// DESIGN: `.rv-button` rules below, token-only. Every declared bg/fg pair
// passes WCAG AA (proven in components.test).

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export type ButtonVariant = 'primary' | 'secondary' | 'danger';
export type ButtonType = 'button' | 'submit' | 'reset';

export interface ButtonProps {
  readonly variant?: ButtonVariant;
  readonly type?: ButtonType;
  readonly disabled?: boolean;
  readonly children?: Child;
}

export const Button: FC<ButtonProps> = ({
  variant = 'primary',
  type = 'button',
  disabled,
  children,
}) => (
  <button class="rv-button" type={type} data-variant={variant} disabled={disabled ?? undefined}>
    {children}
  </button>
);

export const buttonStyle: ComponentStyle = {
  id: 'rv-button',
  css: `.rv-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  padding: 0.375rem 0.75rem;
  border: 1px solid transparent;
  border-radius: 0.375rem;
  font-family: var(--font-sans);
  font-size: 0.875rem;
  font-weight: 500;
  line-height: 1.25rem;
  cursor: pointer;
}
.rv-button[data-variant="primary"] {
  background: var(--color-positive-700);
  color: var(--color-white);
}
.rv-button[data-variant="primary"]:hover {
  background: var(--color-positive-800);
}
.rv-button[data-variant="secondary"] {
  background: var(--color-neutral-200);
  color: var(--color-neutral-900);
}
.rv-button[data-variant="secondary"]:hover {
  background: var(--color-neutral-300);
}
.rv-button[data-variant="danger"] {
  background: var(--color-danger-700);
  color: var(--color-white);
}
.rv-button[data-variant="danger"]:hover {
  background: var(--color-danger-800);
}
.rv-button:focus-visible {
  outline: 2px solid var(--color-info-600);
  outline-offset: 2px;
}
.rv-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}`,
  colorPairs: [
    { bg: { role: 'positive', shade: 700 }, fg: { base: 'white' } },
    { bg: { role: 'neutral', shade: 200 }, fg: { role: 'neutral', shade: 900 } },
    { bg: { role: 'danger', shade: 700 }, fg: { base: 'white' } },
  ],
};
