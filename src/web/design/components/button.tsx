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
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4);
  border: var(--border-width) solid transparent;
  border-radius: var(--radius-md);
  font-family: var(--font-body);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
  cursor: pointer;
}
.rv-button[data-variant="primary"] {
  background: var(--color-brand-700);
  color: var(--color-white);
}
.rv-button[data-variant="primary"]:hover {
  background: var(--color-brand-800);
}
.rv-button[data-variant="secondary"] {
  background: var(--color-slate-100);
  color: var(--color-slate-900);
  border-color: var(--color-slate-300);
}
.rv-button[data-variant="secondary"]:hover {
  background: var(--color-slate-200);
}
.rv-button[data-variant="danger"] {
  background: var(--color-danger-700);
  color: var(--color-white);
}
.rv-button[data-variant="danger"]:hover {
  background: var(--color-danger-800);
}
.rv-button:focus-visible {
  outline: var(--focus-ring-width) solid var(--color-brand-600);
  outline-offset: 2px;
}
.rv-button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}`,
  colorPairs: [
    { bg: { role: 'brand', shade: 700 }, fg: { base: 'white' } },
    { bg: { role: 'slate', shade: 100 }, fg: { role: 'slate', shade: 900 } },
    { bg: { role: 'danger', shade: 700 }, fg: { base: 'white' } },
  ],
};
