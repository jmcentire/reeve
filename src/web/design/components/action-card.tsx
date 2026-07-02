// src/web/design/components/action-card.tsx — the SIGNATURE component of the
// Dispatch language (Phase-1 Slice 1). reeve's core loop rendered once, well:
// the agent (the apprentice) PROPOSES an action; the operator (the objective
// function) reviews the scannable facts and approves or declines it.
//
// STRUCTURE: a semantic <article> with a stable anchor id + `.rv-action-card`.
// A header (proposer + type kicker, the subject <h2>, and a status <Badge>);
// the key facts as a mono <DataList>; an optional summary; and a <footer> of
// decisions that are REAL <form method="post"> posts — the loop works with NO
// JavaScript (HTMX may enhance the same endpoints later).
//
// DESIGN: the one place the language spends boldness — a LEFT STATUS-EDGE whose
// color encodes the real review STATE (proposed = teal/brand, approved =
// emerald, held = amber, blocked/denied = red), keyed off `data-status` (data,
// not design). The status is ALSO carried by the text Badge, so state is never
// conveyed by color alone (accessibility). Everything else stays quiet.

import type { FC } from 'hono/jsx';
import { Badge, type BadgeTone } from './badge.js';
import { Button } from './button.js';
import { DataList, type DataListEntry } from './data-list.js';
import type { ComponentStyle } from './types.js';

/** The real review lifecycle state the status-edge encodes. */
export type ActionStatus = 'proposed' | 'approved' | 'held' | 'blocked';

export interface ActionCardProps {
  /** Anchor id for this card (e.g. `action-<id>`); also an HTMX swap target. */
  readonly id: string;
  readonly actionType: string;
  readonly proposedBy: string;
  readonly subject: string;
  /** The real review state — drives the status-edge color + the status badge. */
  readonly status: ActionStatus;
  /** Scannable key facts (customer, channel, amount…); mono for exact records. */
  readonly facts?: readonly DataListEntry[];
  /** Optional prose summary of the proposed action. */
  readonly summary?: string;
  /** POST target for approve (real form submit; no JS required). */
  readonly approveAction: string;
  readonly declineAction: string;
  readonly approveLabel?: string;
  readonly declineLabel?: string;
  /** When false, the card is view-only (this role cannot decide). */
  readonly decidable?: boolean;
}

const STATUS_TONE: Readonly<Record<ActionStatus, BadgeTone>> = {
  proposed: 'brand',
  approved: 'positive',
  held: 'warning',
  blocked: 'danger',
};

const STATUS_LABEL: Readonly<Record<ActionStatus, string>> = {
  proposed: 'Proposed',
  approved: 'Approved',
  held: 'Held',
  blocked: 'Blocked',
};

export const ActionCard: FC<ActionCardProps> = ({
  id,
  actionType,
  proposedBy,
  subject,
  status,
  facts,
  summary,
  approveAction,
  declineAction,
  approveLabel = 'Approve',
  declineLabel = 'Decline',
  decidable = true,
}) => (
  <article id={id} class="rv-action-card" data-status={status}>
    <header class="rv-action-card__header">
      <div class="rv-action-card__heading">
        <p class="rv-action-card__kicker">
          {proposedBy} · {actionType}
        </p>
        <h2 class="rv-action-card__title">{subject}</h2>
      </div>
      <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>
    </header>
    {facts && facts.length > 0 ? <DataList entries={facts} /> : null}
    {summary !== undefined ? (
      <div class="rv-action-card__body">
        <p class="rv-action-card__summary">{summary}</p>
      </div>
    ) : null}
    {decidable ? (
      <footer class="rv-action-card__actions">
        <form class="rv-action-card__action" method="post" action={approveAction}>
          <Button variant="primary" type="submit">
            {approveLabel}
          </Button>
        </form>
        <form class="rv-action-card__action" method="post" action={declineAction}>
          <Button variant="secondary" type="submit">
            {declineLabel}
          </Button>
        </form>
      </footer>
    ) : (
      <p class="rv-action-card__note">View only — your role can see this but can't decide on it.</p>
    )}
  </article>
);

export const actionCardStyle: ComponentStyle = {
  id: 'rv-action-card',
  css: `.rv-action-card {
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
.rv-action-card[data-status="proposed"] {
  border-left-color: var(--color-brand-600);
}
.rv-action-card[data-status="approved"] {
  border-left-color: var(--color-positive-600);
}
.rv-action-card[data-status="held"] {
  border-left-color: var(--color-warning-500);
}
.rv-action-card[data-status="blocked"] {
  border-left-color: var(--color-danger-600);
}
.rv-action-card__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}
.rv-action-card__kicker {
  margin: 0;
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--color-slate-500);
}
.rv-action-card__title {
  margin: var(--space-1) 0 0;
  font-family: var(--font-display);
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-snug);
  color: var(--color-slate-900);
}
.rv-action-card__body {
  margin: 0;
}
.rv-action-card__summary {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-slate-700);
  white-space: pre-wrap;
}
.rv-action-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.rv-action-card__action {
  margin: 0;
}
.rv-action-card__note {
  margin: 0;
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
