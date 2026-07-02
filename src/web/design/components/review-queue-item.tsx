// src/web/design/components/review-queue-item.tsx — the end-to-end reference
// component (plan 05, Phase 0): one high-traffic operator surface fully
// realized in the Zen-Garden model, composing the Badge + Button primitives.
//
// STRUCTURE: a semantic <article> with a stable anchor id + `.rv-review-item`
// class; header (source + subject <h2> + review-class <Badge>), body, and a
// <footer> of decision actions. The actions are REAL <form method="post"> posts
// — the queue works with NO JavaScript; HTMX may progressively enhance the same
// endpoints later. The review class is carried on `data-review-class` (data),
// and the accent is a CSS-only left border keyed off that attribute (design).
// DESIGN: `.rv-review-item` rules below, token-only; the composed Button/Badge
// carry their own component CSS. This is the pattern a migrated page follows:
// semantic markup + anchor + component classes, ZERO utilities/hex/inline-style.

import type { FC } from 'hono/jsx';
import { Badge, type BadgeTone } from './badge.js';
import { Button } from './button.js';
import type { ComponentStyle } from './types.js';

export type ReviewClass = 'routine' | 'standard' | 'sensitive' | 'restricted';

export interface ReviewQueueItemProps {
  /** The anchor id for this row (e.g. `action-<id>`); also the HTMX swap target. */
  readonly id: string;
  readonly actionType: string;
  readonly proposedBy: string;
  readonly subject: string;
  readonly body: string;
  readonly reviewClass: ReviewClass;
  /** POST target for the approve action (real form submit; no JS required). */
  readonly approveAction: string;
  readonly rejectAction: string;
  /** When false, the row is view-only (role cannot decide). */
  readonly decidable?: boolean;
}

const TONE_BY_REVIEW_CLASS: Readonly<Record<ReviewClass, BadgeTone>> = {
  routine: 'neutral',
  standard: 'info',
  sensitive: 'warning',
  restricted: 'danger',
};

export const ReviewQueueItem: FC<ReviewQueueItemProps> = ({
  id,
  actionType,
  proposedBy,
  subject,
  body,
  reviewClass,
  approveAction,
  rejectAction,
  decidable = true,
}) => (
  <article id={id} class="rv-review-item" data-review-class={reviewClass}>
    <header class="rv-review-item__header">
      <div class="rv-review-item__meta">
        <span class="rv-review-item__source">
          {proposedBy} · {actionType}
        </span>
        <h2 class="rv-review-item__subject">{subject}</h2>
      </div>
      <Badge tone={TONE_BY_REVIEW_CLASS[reviewClass]}>{reviewClass}</Badge>
    </header>
    <div class="rv-review-item__body">
      <p class="rv-review-item__text">{body}</p>
    </div>
    {decidable ? (
      <footer class="rv-review-item__actions">
        <form class="rv-review-item__action" method="post" action={approveAction}>
          <Button variant="primary" type="submit">
            Approve
          </Button>
        </form>
        <form class="rv-review-item__action" method="post" action={rejectAction}>
          <Button variant="danger" type="submit">
            Reject
          </Button>
        </form>
      </footer>
    ) : (
      <footer class="rv-review-item__note">
        View-only — your role can see this but cannot decide on it.
      </footer>
    )}
  </article>
);

export const reviewQueueItemStyle: ComponentStyle = {
  id: 'rv-review-item',
  css: `.rv-review-item {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  background: var(--color-white);
  color: var(--color-slate-900);
  border: var(--border-width) solid var(--color-slate-200);
  border-left-width: var(--edge-width);
  border-radius: var(--radius-lg);
  padding: var(--space-4);
  font-family: var(--font-body);
}
.rv-review-item[data-review-class="routine"] {
  border-left-color: var(--color-slate-400);
}
.rv-review-item[data-review-class="standard"] {
  border-left-color: var(--color-steel-500);
}
.rv-review-item[data-review-class="sensitive"] {
  border-left-color: var(--color-warning-500);
}
.rv-review-item[data-review-class="restricted"] {
  border-left-color: var(--color-danger-600);
}
.rv-review-item__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}
.rv-review-item__source {
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--color-slate-500);
}
.rv-review-item__subject {
  margin: var(--space-1) 0 0;
  font-family: var(--font-display);
  font-size: var(--text-base);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-snug);
  color: var(--color-slate-900);
}
.rv-review-item__text {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-slate-700);
  white-space: pre-wrap;
}
.rv-review-item__actions {
  display: flex;
  gap: var(--space-2);
}
.rv-review-item__action {
  margin: 0;
}
.rv-review-item__note {
  font-size: var(--text-xs);
  font-style: italic;
  color: var(--color-slate-500);
}`,
  colorPairs: [
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 900 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 700 } },
    { bg: { base: 'white' }, fg: { role: 'slate', shade: 500 } },
  ],
};
