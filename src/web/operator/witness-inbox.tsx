// src/web/operator/witness-inbox.tsx — repurposed to the minimal alarm-page
// acknowledgment surface after the two-surface operator-UI collapse.
//
// The old general witness inbox (/operator/witness) is retired. It only ever
// mirrored reeve.action.review decisions and linked BACK to the review queue —
// pure redundancy with "To Do". So GET /operator/witness now redirects: a
// platform admin lands on the alarm-ack surface (so pre-change P1-alarm email
// links, which pointed at /operator/witness, still resolve); every other
// operator lands on their To Do queue (/operator/review-queue).
//
// The ONE capability the inbox had that the review queue lacks — acknowledging a
// platform P1 alarm page (kind reeve.alarm.page, role reeve_platform_admin) —
// lives on at /operator/alarms. Alarm-page decisions are PLATFORM-scoped (no
// tenant_id, only a platform admin is ever authorized), NOT per-tenant, so they
// are deliberately NOT folded into the tenant-scoped To Do queue and this surface
// is kept OUT of the primary operator nav. Witness persistence + stores are
// untouched: mirror.ts still mirrors and the alarm pager still opens decisions.

import { createWitness, getStore } from '@stack/witness';
import type { Decision } from '@stack/witness';
import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { ALARM_PAGE_WITNESS_KIND, ALARM_PAGE_WITNESS_ROLE } from '../../alarms/page-operator.js';
import type { OperatorRole } from '../../domain/types.js';
import { isPlatformAdminEmail } from '../admin/platform-admin.js';
import { requireAuth } from '../auth/middleware.js';
import { Shell } from '../design/shell.js';
import { OperatorHeader } from './page-chrome.js';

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

  // Retired surface. Old links (bookmarks, and pre-change P1-alarm emails that
  // pointed at /operator/witness) must not 404. Platform admins go to the alarm
  // ack surface; every other operator goes to their To Do queue.
  app.get('/operator/witness', (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (isPlatformAdminEmail(auth.operator.email)) return c.redirect('/operator/alarms', 302);
    return c.redirect('/operator/review-queue', 302);
  });

  // Minimal alarm-page acknowledgment surface. Platform-admin only (a non-admin
  // is bounced to their To Do queue — the surface's existence is not disclosed).
  // Lists OPEN reeve.alarm.page decisions, each with an Acknowledge action.
  app.get('/operator/alarms', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    if (!isPlatformAdminEmail(auth.operator.email)) {
      return c.redirect('/operator/review-queue', 302);
    }
    const witness = getWitness();
    const open = await witness.listOpen([ALARM_PAGE_WITNESS_ROLE]);
    // Belt-and-suspenders: alarm pages are platform-global (no tenant_id) and
    // only a platform admin is ever handed ALARM_PAGE_WITNESS_ROLE, so listOpen
    // already returns only their alarm pages — filter to the kind anyway so a
    // future role reuse can never leak a different decision kind here.
    const alarms = open.filter((decision) => decision.kind === ALARM_PAGE_WITNESS_KIND);
    return c.html(
      <AlarmsPage
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        decisions={alarms}
      />,
    );
  });

  app.post('/operator/alarms/:id/acknowledge', async (c) => {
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
      rationale: 'alarm acknowledged from Reeve alarm surface',
    });
    return c.redirect('/operator/alarms', 302);
  });

  return app;
}

export const AlarmsPage: FC<{
  readonly operatorName: string;
  readonly operatorRole: OperatorRole;
  readonly decisions: ReadonlyArray<Decision>;
}> = (props) => (
  <Shell title="Alarms — Reeve" htmx={false}>
    <OperatorHeader
      title="Alarm pages"
      operatorName={props.operatorName}
      role={props.operatorRole}
    />
    <main class="mx-auto max-w-4xl p-8">
      <p class="text-stone-600 mb-6">
        Platform P1 alarm pages awaiting acknowledgment.{' '}
        {props.decisions.length === 0
          ? 'Nothing pending right now.'
          : `${props.decisions.length} open alarm${props.decisions.length === 1 ? '' : 's'}.`}
      </p>

      {props.decisions.length === 0 ? (
        <div class="rounded border border-stone-200 bg-white p-6 text-sm text-stone-600">
          All clear. A page shows up here when an alarm fires and the pager opens a decision for a
          platform admin to acknowledge.
        </div>
      ) : (
        <ul class="space-y-3">
          {props.decisions.map((d) => (
            <AlarmCard key={d.id} decision={d} />
          ))}
        </ul>
      )}
    </main>
  </Shell>
);

const AlarmCard: FC<{ readonly decision: Decision }> = ({ decision }) => {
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
        <span class={overdue ? 'text-red-700' : ''}>
          {overdue ? 'overdue' : `expires ${timeoutAt.toLocaleString()}`}
        </span>
      </div>
      <form method="post" action={`/operator/alarms/${decision.id}/acknowledge`} class="mt-3">
        <button type="submit" class="rounded bg-red-700 px-3 py-1.5 text-sm font-medium text-white">
          Acknowledge alarm
        </button>
      </form>
    </li>
  );
};

function summarizeInput(input: unknown): string {
  if (input === null || typeof input !== 'object') return String(input);
  const obj = input as Record<string, unknown>;
  if (typeof obj.alarm_id === 'string') {
    const description = typeof obj.description === 'string' ? `: ${obj.description}` : '';
    return `${obj.alarm_id}${description}`;
  }
  const keys = Object.keys(obj).slice(0, 3);
  return keys.map((k) => `${k}: ${String(obj[k])}`).join(' · ');
}
