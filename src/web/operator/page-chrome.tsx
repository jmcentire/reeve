// src/web/operator/page-chrome.tsx — the shared operator page chrome.
//
// Every operator page renders the SAME header identity (brand + page title +
// signed-in-as + role) and the SAME back/home affordance, so an operator never
// lands on a page with a divergent header or no way back (the "different
// header, no way back" report). This is COMPOSITION of the governed Dispatch
// primitives (PageHeader + BackLink) — it adds no design primitive and no CSS,
// so it is a feature-layer module, not a design-library change.

import type { FC } from 'hono/jsx';
import type { OperatorRole } from '../../domain/types.js';
import { BackLink, PageHeader } from '../design/components/index.js';

/** `read_only` → `Read Only`; the header's role-chip label. */
export function formatRole(role: OperatorRole): string {
  return role
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export interface OperatorHeaderProps {
  /** The page <h1>, e.g. 'Tickets'. */
  readonly title: string;
  /** The signed-in operator's display name (rendered as "Signed in as …"). */
  readonly operatorName: string;
  /** The operator's role — becomes the header role chip. */
  readonly role: OperatorRole;
  /** Where the back link points. Defaults to the dashboard (home). */
  readonly backHref?: string;
  /** The back link's label. Defaults to 'Dashboard'. */
  readonly backLabel?: string;
}

/**
 * The shared operator PageHeader: the Dispatch header landmark with a consistent
 * identity and a BackLink so every operator page has a way home. Sub-pages point
 * their back link at their parent list (e.g. a ticket detail → Tickets); top-level
 * pages fall back to the dashboard.
 */
export const OperatorHeader: FC<OperatorHeaderProps> = ({
  title,
  operatorName,
  role,
  backHref = '/operator/dashboard',
  backLabel = 'Dashboard',
}) => (
  <PageHeader
    brand="Reeve"
    title={title}
    context={`Signed in as ${operatorName}`}
    role={formatRole(role)}
    nav={<BackLink href={backHref} label={backLabel} />}
  />
);
