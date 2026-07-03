// ops/scripts/design-render.ts — renders each governed component to HTML with
// a deterministic fixture, for the design-contrast CONFORMANCE check (plan 05
// Phase 5) and the contract drift test (contracts.test.ts).
//
// This module lives under ops/ (NOT src/web/design/) on purpose: it imports the
// operator COMPONENTS to render them, which src/web/design/** may not do
// (depcruise `design-pure-presentation`). Contracts stay pure data; rendering
// is done here. Components are pure given props (proven by the Phase-0 render
// goldens), so this needs no DB — empty/simple fixtures render the static
// chrome deterministically, the same philosophy as the golden snapshots.

import { operatorId } from '../../src/domain/types.js';
import { ChatPage } from '../../src/web/operator/chat.js';
import { DashboardPage } from '../../src/web/operator/dashboard.js';
import { InboxPage } from '../../src/web/operator/notifications.js';
import { ReviewQueuePage } from '../../src/web/operator/review-queue.js';

/** Stringify a Hono JSX node (sync string or Promise<string>). */
async function renderToHtml(node: unknown): Promise<string> {
  const value = (node as { toString(): string | Promise<string> }).toString();
  return typeof value === 'string' ? value : await value;
}

/** contractId → a thunk that renders its component with a deterministic fixture. */
const RENDERERS: Readonly<Record<string, () => Promise<string>>> = {
  'chat-thread': () =>
    renderToHtml(
      ChatPage({ operatorName: 'Ada', operatorRole: 'owner', activeHat: 'operations', turns: [] }),
    ),
  'queue-list': () =>
    renderToHtml(
      ReviewQueuePage({
        actions: [],
        operatorName: 'Ada',
        operatorRole: 'owner',
        viewerOperatorId: operatorId('operator-1'),
        businessName: 'Acme Plumbing',
      }),
    ),
  'inbox-section': () =>
    renderToHtml(InboxPage({ items: [], operatorName: 'Ada', operatorRole: 'owner' })),
  'dashboard-bell': () =>
    renderToHtml(
      DashboardPage({
        operatorName: 'Ada',
        operatorRole: 'owner',
        skills: [],
        apprenticeReachable: false,
        stories: [],
        vigil: { status: 'unreachable', reason: 'vigil not configured' },
      }),
    ),
};

/** True when a contract id has a wired renderer. */
export function hasRenderer(contractId: string): boolean {
  return contractId in RENDERERS;
}

/** Render one contract's component to full-page HTML. */
export async function renderContract(contractId: string): Promise<string> {
  const renderer = RENDERERS[contractId];
  if (renderer === undefined) {
    throw new Error(
      `no renderer wired for contract '${contractId}' (ops/scripts/design-render.ts)`,
    );
  }
  return renderer();
}

/** Render every wired contract to full-page HTML: contractId → html. */
export async function renderAllContracts(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const contractId of Object.keys(RENDERERS)) {
    out.set(contractId, await renderContract(contractId));
  }
  return out;
}
