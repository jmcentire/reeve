// src/web/design/components/callout.tsx — the Callout / Alert primitive
// (Dispatch language, Phase-1 Slice 1). The dashboard's status boxes.
//
// STRUCTURE: a <div> with a semantic TONE on `data-tone` (data, not design) and
// an optional title. A danger callout defaults to role="alert" so assistive tech
// announces an error; other tones default to no live role (they are contextual).
// The tone is carried by the title text + placement, never color alone. No JS.
// DESIGN: `.rv-callout`, token-only — a tinted surface with a left accent edge.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export type CalloutTone = 'info' | 'caution' | 'danger' | 'positive';
export type CalloutRole = 'alert' | 'status';

export interface CalloutProps {
  readonly tone?: CalloutTone;
  readonly title?: string;
  /** ARIA live role. Defaults to 'alert' for danger, otherwise unset. */
  readonly role?: CalloutRole;
  readonly children?: Child;
}

export const Callout: FC<CalloutProps> = ({ tone = 'info', title, role, children }) => {
  const liveRole = role ?? (tone === 'danger' ? 'alert' : undefined);
  return (
    <div class="rv-callout" data-tone={tone} role={liveRole}>
      {title !== undefined ? <p class="rv-callout__title">{title}</p> : null}
      <div class="rv-callout__body">{children}</div>
    </div>
  );
};

export const calloutStyle: ComponentStyle = {
  id: 'rv-callout',
  css: `.rv-callout {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  border: var(--border-width) solid transparent;
  border-left-width: var(--edge-width);
  border-radius: var(--radius-md);
  padding: var(--space-3) var(--space-4);
  font-family: var(--font-body);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
}
.rv-callout__title {
  margin: 0;
  font-weight: var(--weight-semibold);
}
.rv-callout__body {
  margin: 0;
}
.rv-callout[data-tone="info"] {
  background: var(--color-steel-50);
  border-color: var(--color-steel-200);
  border-left-color: var(--color-steel-500);
  color: var(--color-steel-900);
}
.rv-callout[data-tone="caution"] {
  background: var(--color-warning-50);
  border-color: var(--color-warning-200);
  border-left-color: var(--color-warning-500);
  color: var(--color-warning-900);
}
.rv-callout[data-tone="danger"] {
  background: var(--color-danger-50);
  border-color: var(--color-danger-200);
  border-left-color: var(--color-danger-600);
  color: var(--color-danger-900);
}
.rv-callout[data-tone="positive"] {
  background: var(--color-positive-50);
  border-color: var(--color-positive-200);
  border-left-color: var(--color-positive-600);
  color: var(--color-positive-900);
}`,
  colorPairs: [
    { bg: { role: 'steel', shade: 50 }, fg: { role: 'steel', shade: 900 } },
    { bg: { role: 'warning', shade: 50 }, fg: { role: 'warning', shade: 900 } },
    { bg: { role: 'danger', shade: 50 }, fg: { role: 'danger', shade: 900 } },
    { bg: { role: 'positive', shade: 50 }, fg: { role: 'positive', shade: 900 } },
  ],
};
