// /operator/witness — canonical inbox for human-in-the-loop
// decisions across the Exemplar stack. Reeve's existing review
// queue (/operator/review-queue) shows just Reeve actions; this
// surface aggregates ALL open witness decisions for kinds Reeve
// participates in.
//
// Phase 2F migration target: when other Exemplar consumers (scram
// confirmations, covenant policy approvals, signet rule changes)
// also use witness, those decisions surface here too. Today the
// only kind is reeve.action.review (mirrored from createAction).

import { createWitness, getStore } from '@stack/witness';
import type { Decision } from '@stack/witness';
import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { ALARM_PAGE_WITNESS_KIND, ALARM_PAGE_WITNESS_ROLE } from '../../alarms/page-operator.js';
import { isPlatformAdminEmail } from '../admin/platform-admin.js';
import { requireAuth } from '../auth/middleware.js';

let cachedWitness: ReturnType<typeof createWitness> | undefined;
function getWitness(): ReturnType<typeof createWitness> {
  if (!cachedWitness) {
    cachedWitness = createWitness({
      policies: { 'reeve.action.review': { requiresTwoPerson: false } },
    });
  }
  return cachedWitness;
}

export function witnessInboxRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/witness', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const witness = getWitness();
    const roles = [
      auth.operator.role,
      ...(isPlatformAdminEmail(auth.operator.email) ? [ALARM_PAGE_WITNESS_ROLE] : []),
    ];
    const open = await witness.listOpen(roles);
    return c.html(<WitnessInboxPage operatorName={auth.operator.displayName} decisions={open} />);
  });

  app.post('/operator/witness/:id/acknowledge', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (!isPlatformAdminEmail(auth.operator.email)) return c.json({ error: 'not_found' }, 404);

    const decision = await getStore().get(c.req.param('id'));
    if (
      !decision ||
      decision.kind !== ALARM_PAGE_WITNESS_KIND ||
      !decision.authorizedRoles.includes(ALARM_PAGE_WITNESS_ROLE)
    ) {
      return c.json({ error: 'not_found' }, 404);
    }

    const witness = getWitness();
    await witness.answer({
      decisionId: decision.id,
      operator: auth.operator.id,
      answer: { decision: 'approved', acknowledgement: true },
      rationale: 'alarm acknowledged from Reeve Witness inbox',
    });
    return c.redirect('/operator/witness');
  });

  return app;
}

const WitnessInboxPage: FC<{
  readonly operatorName: string;
  readonly decisions: ReadonlyArray<Decision>;
}> = (props) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Witness Inbox — Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-4xl p-8">
        <header class="mb-6 flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">Witness inbox</h1>
          <a href="/operator/dashboard" class="text-sm text-stone-600 underline">
            Back to dashboard
          </a>
        </header>
        <p class="text-stone-600 mb-6">
          Decisions awaiting human resolution across the stack.{' '}
          {props.decisions.length === 0
            ? 'Nothing pending right now.'
            : `${props.decisions.length} open decision${props.decisions.length === 1 ? '' : 's'}.`}
        </p>

        {props.decisions.length === 0 ? (
          <div class="rounded border border-stone-200 bg-white p-6 text-sm text-stone-600">
            All clear. New decisions will surface here when an agent proposes a sensitive action or
            another stack component asks for human approval.
          </div>
        ) : (
          <ul class="space-y-3">
            {props.decisions.map((d) => (
              <DecisionCard key={d.id} decision={d} />
            ))}
          </ul>
        )}
      </main>
    </body>
  </html>
);

const DecisionCard: FC<{ readonly decision: Decision }> = ({ decision }) => {
  const created = new Date(decision.createdAt);
  const timeoutAt = new Date(decision.timeoutAt);
  const overdue = timeoutAt.getTime() < Date.now();
  const inputSummary = summarizeInput(decision.input);
  return (
    <li class="rounded border border-stone-200 bg-white p-4">
      <div class="flex items-baseline justify-between mb-2">
        <h2 class="font-medium">{decision.kind}</h2>
        <span class="text-xs text-stone-500">{created.toLocaleString()}</span>
      </div>
      <p class="text-sm text-stone-700 mb-2">{inputSummary}</p>
      <div class="flex items-center gap-3 text-xs text-stone-500">
        <span>id: {decision.id.slice(0, 8)}…</span>
        <span>roles: {decision.authorizedRoles.join(', ')}</span>
        <span class={overdue ? 'text-red-700' : ''}>
          {overdue ? 'overdue' : `expires ${timeoutAt.toLocaleString()}`}
        </span>
        {decision.requiresTwoPerson ? (
          <span class="bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded">two-person</span>
        ) : null}
        {decision.firstOperator ? (
          <span class="bg-blue-100 text-blue-800 px-1.5 py-0.5 rounded">first answer in</span>
        ) : null}
      </div>
      {decision.kind === 'reeve.action.review' ? (
        <div class="mt-3">
          <a
            href={`/operator/review-queue#action-${(decision.input as { action_id?: string })?.action_id ?? ''}`}
            class="text-sm text-stone-900 underline"
          >
            Open in review queue →
          </a>
        </div>
      ) : null}
      {decision.kind === ALARM_PAGE_WITNESS_KIND ? (
        <form method="post" action={`/operator/witness/${decision.id}/acknowledge`} class="mt-3">
          <button
            type="submit"
            class="rounded bg-red-700 px-3 py-1.5 text-sm font-medium text-white"
          >
            Acknowledge alarm
          </button>
        </form>
      ) : null}
    </li>
  );
};

function summarizeInput(input: unknown): string {
  if (input === null || typeof input !== 'object') return String(input);
  const obj = input as Record<string, unknown>;
  if (typeof obj.action_type === 'string') {
    const review = obj.review_class ? ` (${obj.review_class})` : '';
    return `${String(obj.action_type)}${review}`;
  }
  const keys = Object.keys(obj).slice(0, 3);
  return keys.map((k) => `${k}: ${String(obj[k])}`).join(' · ');
}
