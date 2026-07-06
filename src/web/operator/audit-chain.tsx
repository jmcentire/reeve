// Operator-facing audit chain verification surface (#90). Owner-only route that
// verifies the tenant's event hash chain and SHOWS it. The eventual Tessera
// sidecar (Rust binary on its own Fly volume) will publish externally-anchored
// proofs; until then this surface is reeve's first-line auditor.
//
// Operator UX (north star: "not a mystery button"): on page load the GET handler
// runs `verifyEventChain` server-side and renders the status immediately — no
// JavaScript and no button click required to SEE whether the log is intact. It
// also lists the most recent chained events (time / type / actor / short hash /
// linkage indicator) so "see the chain" is literally possible. A "Re-check now"
// button is progressive enhancement only: it htmx-replaces the status panel with
// a freshly-recomputed result; the panel already carries a real result without it.
//
// Authorization: requires owner role. The chain is part of the audit posture
// operators sign off on; non-owners shouldn't trigger arbitrary full-table scans
// of their event log.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { OperatorRole } from '../../domain/types.js';
import {
  type RecentChainEvent,
  listRecentChainEvents,
  verifyEventChain,
} from '../../persistence/event-chain.js';
import { requireAuth } from '../auth/middleware.js';
import { Shell } from '../design/shell.js';
import { OperatorHeader } from './page-chrome.js';

type VerifyResult = Awaited<ReturnType<typeof verifyEventChain>>;

export function auditChainRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/audit-chain', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    // Verify + read the recent chain server-side so the status and the chain
    // both render without any JavaScript.
    const [result, recent] = await Promise.all([
      verifyEventChain(auth.tenantId),
      listRecentChainEvents(auth.tenantId, 20),
    ]);
    return c.html(
      <ChainPage
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        result={result}
        recent={recent}
        checkedAt={new Date()}
      />,
    );
  });

  app.post('/operator/audit-chain/verify', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    const result = await verifyEventChain(auth.tenantId);
    return c.html(<ChainStatus result={result} checkedAt={new Date()} />);
  });

  return app;
}

const NotPermitted: FC = () => (
  <html lang="en">
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <p>The audit-chain verifier is owner-only.</p>
      </main>
    </body>
  </html>
);

const ChainPage: FC<{
  readonly operatorName: string;
  readonly operatorRole: OperatorRole;
  readonly result: VerifyResult;
  readonly recent: readonly RecentChainEvent[];
  readonly checkedAt: Date;
}> = ({ operatorName, operatorRole, result, recent, checkedAt }) => (
  <Shell title="Audit chain · Reeve" htmx="1.9.10">
    <OperatorHeader title="Audit chain" operatorName={operatorName} role={operatorRole} />
    <main class="mx-auto max-w-2xl p-8">
      <p class="text-sm text-stone-600">
        Every event written to the audit log records the SHA-256 hash of its predecessor and its own
        hash. This page walks the chain and recomputes on load; any mismatch flags tampering.
      </p>

      {/* Status renders server-side (no JS needed). "Re-check now" is progressive
          enhancement: it htmx-replaces the panel with a fresh recomputation. */}
      <section id="chain-status" class="mt-6">
        <ChainStatus result={result} checkedAt={checkedAt} />
      </section>
      <div class="mt-4">
        <button
          type="button"
          class="rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
          hx-post="/operator/audit-chain/verify"
          hx-target="#chain-status"
          hx-swap="innerHTML"
        >
          Re-check now
        </button>
      </div>

      <ChainList recent={recent} />
    </main>
  </Shell>
);

const ChainStatus: FC<{
  readonly result: VerifyResult;
  readonly checkedAt: Date;
}> = ({ result, checkedAt }) => {
  if (result.tamperedAtEventId === null) {
    return (
      <div class="rounded-md border border-emerald-200 bg-emerald-50 p-4 text-sm">
        <p class="font-medium text-emerald-900">
          Audit chain intact — {result.chainedEvents} event
          {result.chainedEvents === 1 ? '' : 's'} verified.
        </p>
        <p class="mt-1 text-emerald-800">
          As of {checkedAt.toLocaleString()}.
          {result.preChainEvents > 0
            ? ` ${result.preChainEvents} pre-chain event${
                result.preChainEvents === 1 ? '' : 's'
              } skipped.`
            : ''}
        </p>
      </div>
    );
  }
  return (
    <div class="rounded-md border border-red-200 bg-red-50 p-4 text-sm">
      <p class="font-medium text-red-900">Tampering detected.</p>
      <p class="mt-1 text-red-800">
        First mismatch at event{' '}
        <code class="rounded bg-red-100 px-1 font-mono text-xs">{result.tamperedAtEventId}</code>.
      </p>
      <p class="mt-2 text-red-800">{result.tamperedReason}</p>
      <p class="mt-2 text-red-800">
        {result.chainedEvents} event{result.chainedEvents === 1 ? '' : 's'} verified before the
        mismatch. Checked {checkedAt.toLocaleString()}.
      </p>
    </div>
  );
};

// The chain itself, newest first: a readable row per event so "see the chain"
// is literally possible. Each row shows the time, event type, actor, this event's
// short hash, and a short prev-hash so the linkage (prev → this) is visible.
const ChainList: FC<{ readonly recent: readonly RecentChainEvent[] }> = ({ recent }) => {
  if (recent.length === 0) {
    return (
      <section class="mt-8">
        <h2 class="text-sm font-medium text-stone-900">The chain</h2>
        <p class="mt-2 rounded border border-stone-200 bg-white p-4 text-sm text-stone-600">
          No chained events yet. As the audit log records events, the most recent ones appear here.
        </p>
      </section>
    );
  }
  return (
    <section class="mt-8">
      <h2 class="text-sm font-medium text-stone-900">The chain — {recent.length} most recent</h2>
      <ol class="mt-3 space-y-2">
        {recent.map((e) => (
          <li key={e.id} class="rounded border border-stone-200 bg-white p-3 text-sm">
            <div class="flex items-baseline justify-between gap-3">
              <span class="font-medium text-stone-900">{e.eventType}</span>
              <time class="text-xs text-stone-500" datetime={e.occurredAt.toISOString()}>
                {e.occurredAt.toLocaleString()}
              </time>
            </div>
            <div class="mt-1 flex flex-wrap items-center gap-3 text-xs text-stone-500">
              <span>actor: {e.actor}</span>
              <span>
                {shortHash(e.prevHash)} <span aria-hidden="true">→</span>{' '}
                <code class="rounded bg-stone-100 px-1 font-mono">{shortHash(e.thisHash)}</code>
              </span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
};

/** First 8 hex chars of a chain hash, or a dash for the chain root's null prev. */
function shortHash(hash: string | null): string {
  if (hash === null || hash.length === 0) return '(root)';
  return hash.slice(0, 8);
}
