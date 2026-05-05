// Business-analyst chat surface (slice #4). Owner + bookkeeper
// only — the route layer enforces the gate; the agent itself is
// also read-only by construction so even a leak past the gate
// can't mutate state.
//
// Each Q&A is its own row in business_analyses; the chat surface
// renders the most recent N analyses ordered by created_at and
// posts new questions to /operator/analyst/turn. The HTMX swap
// returns the freshly-extended thread region.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { runAnalystTurn } from '../../agents/business-analyst.js';
import type { AgentTransport } from '../../agents/runtime.js';
import { canSeeFinancials } from '../../domain/operator-authority.js';
import type { OperatorRole } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import {
  type BusinessAnalysis,
  getBusinessAnalysisById,
  listBusinessAnalyses,
} from '../../persistence/business-analyses.js';
import { getTenantById } from '../../persistence/tenants.js';
import { requireAuth } from '../auth/middleware.js';

export interface AnalystRoutesConfig {
  readonly transport: AgentTransport;
}

const ANALYST_ROLES: ReadonlySet<OperatorRole> = new Set(['owner', 'bookkeeper']);

export function analystRoutes(config: AnalystRoutesConfig): Hono {
  const app = new Hono();

  app.get('/operator/analyst', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (!ANALYST_ROLES.has(auth.operator.role)) {
      return c.html(<NotPermitted role={auth.operator.role} />, 403);
    }
    const analyses = await listBusinessAnalyses(auth.tenantId, { limit: 20 });
    return c.html(
      <AnalystPage operatorName={auth.operator.displayName} analyses={analyses} />,
    );
  });

  app.post('/operator/analyst/turn', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (!ANALYST_ROLES.has(auth.operator.role)) {
      return c.html(<NotPermitted role={auth.operator.role} />, 403);
    }
    const form = await c.req.formData();
    const question = (form.get('question') ?? '').toString().trim();
    if (!question) {
      const analyses = await listBusinessAnalyses(auth.tenantId, { limit: 20 });
      return c.html(<AnalysesThread analyses={analyses} />);
    }

    const tenant = await getTenantById(auth.tenantId);
    const tenantName = tenant?.name ?? 'your business';

    try {
      await runAnalystTurn({
        transport: config.transport,
        tenantId: auth.tenantId,
        tenantName,
        operatorId: auth.operator.id,
        question,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: reason, tenantId: auth.tenantId, operatorId: auth.operator.id },
        'business-analyst turn failed',
      );
      // Continue rendering — the most-recent thread will still
      // surface previously-saved analyses; the operator just
      // doesn't see a new row for the failed attempt.
    }

    const analyses = await listBusinessAnalyses(auth.tenantId, { limit: 20 });
    return c.html(<AnalysesThread analyses={analyses} />);
  });

  // Single-analysis permalink page. Useful for sharing or for
  // bookmarking an answer for later. Same gate as the chat itself.
  app.get('/operator/analyst/reports/:id', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (!ANALYST_ROLES.has(auth.operator.role)) {
      return c.html(<NotPermitted role={auth.operator.role} />, 403);
    }
    const id = c.req.param('id');
    const analysis = await getBusinessAnalysisById(auth.tenantId, id);
    if (!analysis) return c.html(<NotFound />, 404);
    return c.html(<ReportPage analysis={analysis} />);
  });

  return app;
}

const NotPermitted: FC<{ readonly role: OperatorRole }> = ({ role }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Not permitted · Reeve</title>
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <h1 class="text-xl font-semibold">Analyst is owner-or-bookkeeper only</h1>
        <p class="mt-3 text-sm text-stone-700">
          The business analyst surfaces revenue and other tenant-wide financials. Your role (
          {role}) doesn't have access to financial views. Ask your account owner if this should
          change.
        </p>
        <p class="mt-3 text-sm">
          <a class="underline" href="/operator/dashboard">
            ← back to dashboard
          </a>
        </p>
      </main>
    </body>
  </html>
);

const NotFound: FC = () => (
  <html lang="en">
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-xl p-8">
        <p>Analysis not found in this tenant.</p>
        <p class="mt-3 text-sm">
          <a class="underline" href="/operator/analyst">
            ← back to the analyst
          </a>
        </p>
      </main>
    </body>
  </html>
);

interface AnalystPageProps {
  readonly operatorName: string;
  readonly analyses: readonly BusinessAnalysis[];
}

const AnalystPage: FC<AnalystPageProps> = ({ operatorName, analyses }) => {
  void canSeeFinancials; // imported for the constraint check; referenced for the lint
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Analyst · Reeve</title>
        <script src="https://cdn.tailwindcss.com" />
        <script src="https://unpkg.com/htmx.org@1.9.10" />
      </head>
      <body class="bg-stone-50 text-stone-900 font-sans">
        <main class="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-6">
          <header class="flex items-baseline justify-between">
            <h1 class="text-2xl font-semibold">Business analyst</h1>
            <a class="text-sm text-stone-500 hover:underline" href="/operator/dashboard">
              ← dashboard
            </a>
          </header>
          <p class="mt-1 text-sm text-stone-600">
            Signed in as {operatorName}. Ask quantitative questions about your business — queue
            depth, revenue, customer growth, ticket health. Answers are read-only and saved for
            later reference.
          </p>

          <section id="analyses-thread" class="mt-6 flex-1">
            <AnalysesThread analyses={analyses} />
          </section>

          <form
            class="mt-4 flex items-end gap-2"
            hx-post="/operator/analyst/turn"
            hx-target="#analyses-thread"
            hx-swap="innerHTML"
            hx-on--after-request="this.querySelector('textarea').value = ''"
          >
            <textarea
              class="min-h-[3rem] flex-1 resize-y rounded-md border border-stone-300 bg-white p-2 text-sm focus:border-stone-500 focus:outline-none"
              name="question"
              placeholder="How are we doing this month? What's in the queue?"
              required
            />
            <button
              type="submit"
              class="rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
            >
              Ask
            </button>
          </form>
        </main>
      </body>
    </html>
  );
};

export const AnalysesThread: FC<{ readonly analyses: readonly BusinessAnalysis[] }> = ({
  analyses,
}) => (
  <ul class="flex flex-col gap-4">
    {analyses.length === 0 ? (
      <li class="rounded-md border border-dashed border-stone-300 bg-white p-4 text-sm text-stone-500">
        No analyses yet. Try asking "how big is the review queue right now?" or "what was revenue
        in the last 30 days?".
      </li>
    ) : null}
    {analyses.map((a) => (
      <li key={a.id}>
        <AnalysisCard analysis={a} />
      </li>
    ))}
  </ul>
);

const AnalysisCard: FC<{ readonly analysis: BusinessAnalysis }> = ({ analysis }) => (
  <article class="rounded-md border border-stone-200 bg-white p-4 text-sm">
    <header class="mb-2 flex items-baseline justify-between gap-2">
      <p class="font-medium text-stone-900">{analysis.question}</p>
      <a
        class="text-xs text-stone-500 hover:underline"
        href={`/operator/analyst/reports/${analysis.id}`}
      >
        permalink
      </a>
    </header>
    <pre class="whitespace-pre-wrap font-sans text-stone-800">{analysis.answer}</pre>
    <footer class="mt-3 flex items-center gap-3 text-xs text-stone-500">
      <time datetime={analysis.createdAt.toISOString()}>{formatRelative(analysis.createdAt)}</time>
      {analysis.toolsCalled.length > 0 ? (
        <span>· tools: {analysis.toolsCalled.join(', ')}</span>
      ) : null}
    </footer>
  </article>
);

const ReportPage: FC<{ readonly analysis: BusinessAnalysis }> = ({ analysis }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Analysis · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-2xl p-8">
        <header class="mb-4 flex items-baseline justify-between">
          <h1 class="text-xl font-semibold">Saved analysis</h1>
          <a class="text-sm text-stone-500 hover:underline" href="/operator/analyst">
            ← analyst
          </a>
        </header>
        <AnalysisCard analysis={analysis} />
      </main>
    </body>
  </html>
);

function formatRelative(date: Date): string {
  const ms = Date.now() - date.getTime();
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}
