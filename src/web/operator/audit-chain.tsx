// Operator-facing audit chain verification surface (#90). Admin-only
// route that runs `verifyEventChain` for the current tenant and
// renders the result. The eventual Tessera sidecar (Rust binary on
// its own Fly volume) will publish externally-anchored proofs; until
// then this surface is reeve's first-line auditor, exposing whether
// the event log is intact at any moment.
//
// Operator UX: a single button "Verify audit chain" that triggers
// HTMX-replace of a status panel. The panel shows event counts +
// either a green "intact" badge or a red "tampering detected at
// event X" banner with the offending event id.
//
// Authorization: requires owner role. The chain is part of the
// audit posture that operators sign off on; non-owners shouldn't
// trigger arbitrary full-table scans of their event log.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { verifyEventChain } from '../../persistence/event-chain.js';
import { requireAuth } from '../auth/middleware.js';

export function auditChainRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/audit-chain', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    return c.html(<ChainPage operatorName={auth.operator.displayName} />);
  });

  app.post('/operator/audit-chain/verify', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (auth.operator.role !== 'owner') {
      return c.html(<NotPermitted />, 403);
    }
    const result = await verifyEventChain(auth.tenantId);
    return c.html(<ChainStatus result={result} />);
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

const ChainPage: FC<{ readonly operatorName: string }> = ({ operatorName }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Audit chain · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@1.9.10" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-2xl p-8">
        <h1 class="text-2xl font-semibold">Audit chain</h1>
        <p class="mt-1 text-sm text-stone-600">
          Signed in as {operatorName}. Every event written to the audit log records the SHA-256 hash
          of its predecessor and its own hash. The verifier walks the chain and recomputes; any
          mismatch flags tampering.
        </p>
        <div class="mt-6">
          <button
            type="button"
            class="rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
            hx-post="/operator/audit-chain/verify"
            hx-target="#chain-status"
            hx-swap="innerHTML"
          >
            Verify audit chain
          </button>
        </div>
        <section id="chain-status" class="mt-6">
          <p class="text-sm text-stone-500">No verification run yet.</p>
        </section>
      </main>
    </body>
  </html>
);

const ChainStatus: FC<{
  readonly result: Awaited<ReturnType<typeof verifyEventChain>>;
}> = ({ result }) => {
  if (result.tamperedAtEventId === null) {
    return (
      <div class="rounded-md border border-emerald-200 bg-emerald-50 p-4 text-sm">
        <p class="font-medium text-emerald-900">Audit chain intact.</p>
        <p class="mt-1 text-emerald-800">
          {result.chainedEvents} chained event{result.chainedEvents === 1 ? '' : 's'} verified.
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
        mismatch.
      </p>
    </div>
  );
};
