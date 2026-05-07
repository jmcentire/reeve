// Operator dashboard — morning-summary surface for v0.5.
//
// Shows per-skill apprentice correlation so the operator can see at
// a glance how well the agent's drafts match what they actually
// approve. As the agent earns trust per action class, action classes
// graduate from apprentice phase_0..phase_2 (reeve Phase 1) to
// phase_3 (Phase 2 — shadow + correlation) to phase_4 (Phase 3 —
// autonomous on routine).
//
// Layout: a table per (action_class) with confidence percentage,
// reeve phase, total decisions, and a link to the review queue.
// When apprentice is unconfigured or unreachable, the surface
// renders an empty-state and a note that phase tracking is offline
// — the review queue still works the same.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import {
  ApprenticeError,
  type ApprenticePhase,
  type SkillStatus,
  getApprenticeClient,
} from '../../apprentice/index.js';
import { type Story, correlateRecentStories } from '../../chronicler/correlate.js';
import { renderStory } from '../../chronicler/render.js';
import type { TenantId } from '../../domain/types.js';
import { mapApprenticePhaseToReevePhase } from '../../hypervisor/phase.js';
import { logger } from '../../observability/logger.js';
import { type VigilAnomaly, listVigilAnomalies } from '../../observability/vigil/client.js';
import { requireAuth } from '../auth/middleware.js';

type VigilSection =
  | { readonly status: 'ok'; readonly anomalies: readonly VigilAnomaly[] }
  | { readonly status: 'unreachable'; readonly reason: string };

export function operatorDashboardRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/dashboard', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;

    const [skills, stories, vigilResult] = await Promise.all([
      loadTenantSkills(auth.tenantId),
      // Chronicler (#94) — recent stories from the event log,
      // grouped by correlation_id and rendered as one-line
      // headlines. minEventsPerStory=2 filters out singleton
      // noise (lone webhook receipts that haven't escalated).
      correlateRecentStories({ tenantId: auth.tenantId, limit: 200, minEventsPerStory: 2 }).catch(
        (err) => {
          logger.debug({ tenantId: auth.tenantId, err }, 'chronicler load failed for dashboard');
          return [] as readonly Story[];
        },
      ),
      // Vigil — off-path anomaly detection. Surfaces drift in
      // operation rates (e.g., LLM timeouts spiking 15x baseline).
      // Graceful degrade when vigil isn't configured/reachable;
      // dashboard shows a hint instead of failing.
      listVigilAnomalies({ tenantId: auth.tenantId, since: '24h', limit: 10 }),
    ]);
    const vigilSection: VigilSection =
      vigilResult.status === 'ok'
        ? { status: 'ok', anomalies: vigilResult.anomalies }
        : { status: 'unreachable', reason: vigilResult.reason };
    return c.html(
      <DashboardPage
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        skills={skills.skills}
        apprenticeReachable={skills.apprenticeReachable}
        stories={stories.slice(0, 6)}
        vigil={vigilSection}
      />,
    );
  });

  return app;
}

interface TenantSkillsResult {
  readonly skills: readonly TenantSkill[];
  readonly apprenticeReachable: boolean;
}

interface TenantSkill {
  readonly actionClass: string;
  readonly status: SkillStatus;
}

async function loadTenantSkills(tenantId: TenantId): Promise<TenantSkillsResult> {
  const client = getApprenticeClient();
  try {
    const report = await client.getStatus();
    const prefix = `${tenantId}:`;
    const skills: TenantSkill[] = [];
    for (const status of report.tasks) {
      if (status.task_name.startsWith(prefix)) {
        skills.push({
          actionClass: status.task_name.slice(prefix.length),
          status,
        });
      }
    }
    skills.sort((a, b) => a.actionClass.localeCompare(b.actionClass));
    return { skills, apprenticeReachable: true };
  } catch (err) {
    if (err instanceof ApprenticeError) {
      logger.debug(
        { tenantId, status: err.status, endpoint: err.endpoint },
        'apprentice status unreachable for dashboard',
      );
    }
    return { skills: [], apprenticeReachable: false };
  }
}

// ---- Rendering ----

interface DashboardProps {
  readonly operatorName: string;
  readonly operatorRole: import('../../domain/types.js').OperatorRole;
  readonly skills: readonly TenantSkill[];
  readonly apprenticeReachable: boolean;
  readonly stories: readonly Story[];
  readonly vigil: VigilSection;
}

const DashboardPage: FC<DashboardProps> = (props) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <title>Reeve — Dashboard</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@1.9.10" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-3xl p-8">
        <header class="mb-6 flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">Good morning, {props.operatorName}.</h1>
          <div
            id="dashboard-bell"
            hx-get="/operator/notifications/bell"
            hx-trigger="load, every 30s"
            hx-swap="innerHTML"
          />
        </header>
        <p class="text-stone-600 mb-6">Here's how Reeve has been agreeing with you lately.</p>

        <SkillsTable skills={props.skills} apprenticeReachable={props.apprenticeReachable} />

        <RecentActivity stories={props.stories} />

        <Anomalies vigil={props.vigil} />

        <div class="mt-8 flex gap-3">
          <a
            href="/operator/review-queue"
            class="bg-stone-900 text-white px-4 py-2 rounded text-sm font-medium hover:bg-stone-800"
          >
            Open the review queue
          </a>
          <a
            href="/operator/tickets"
            class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
          >
            Tickets
          </a>
          <a
            href="/operator/customers"
            class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
          >
            Customers
          </a>
          <a
            href="/operator/audit-chain"
            class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
          >
            Audit chain
          </a>
          <a
            href="/operator/settings"
            class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
          >
            Settings
          </a>
          <a
            href="/operator/team"
            class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
          >
            Team
          </a>
          {props.operatorRole === 'owner' || props.operatorRole === 'bookkeeper' ? (
            <a
              href="/operator/analyst"
              class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
            >
              Analyst
            </a>
          ) : null}
          {props.operatorRole === 'owner' ? (
            <a
              href="/operator/settings/public-profile"
              class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
            >
              Public profile
            </a>
          ) : null}
          {props.operatorRole === 'owner' ? (
            <a
              href="/operator/integrations"
              class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
            >
              Integrations
            </a>
          ) : null}
          <a
            href="/operator/witness"
            class="bg-white border border-stone-300 text-stone-900 px-4 py-2 rounded text-sm font-medium hover:bg-stone-100"
          >
            Witness inbox
          </a>
        </div>
      </main>
    </body>
  </html>
);

const SkillsTable: FC<{
  readonly skills: readonly TenantSkill[];
  readonly apprenticeReachable: boolean;
}> = (props) => {
  if (!props.apprenticeReachable) {
    return (
      <div class="bg-amber-50 border border-amber-200 rounded p-4 text-sm text-amber-900">
        <p class="font-medium mb-1">Phase tracking offline.</p>
        <p>
          Reeve can't reach the apprentice service right now, so the per-skill correlation table is
          empty. The review queue still works the same — every action queues for your review. Phase
          tracking will resume automatically when the service is back.
        </p>
      </div>
    );
  }

  if (props.skills.length === 0) {
    return (
      <div class="bg-stone-100 rounded p-4 text-sm text-stone-700">
        <p class="font-medium mb-1">No correlation data yet.</p>
        <p>
          Once the receptionist has drafted a few actions and you've approved or edited them, this
          table will fill in. Each action class earns its own phase progression independently.
        </p>
      </div>
    );
  }

  return (
    <div class="overflow-x-auto rounded border border-stone-200 bg-white">
      <table class="w-full text-sm">
        <thead class="bg-stone-100 text-stone-700">
          <tr>
            <th class="text-left px-4 py-2 font-medium">Action class</th>
            <th class="text-right px-4 py-2 font-medium">Agreement</th>
            <th class="text-left px-4 py-2 font-medium">Reeve phase</th>
            <th class="text-left px-4 py-2 font-medium">Apprentice phase</th>
          </tr>
        </thead>
        <tbody>
          {props.skills.map((s) => (
            <SkillRow key={s.actionClass} skill={s} />
          ))}
        </tbody>
      </table>
    </div>
  );
};

const SkillRow: FC<{ readonly skill: TenantSkill }> = ({ skill }) => {
  const reevePhase = mapApprenticePhaseToReevePhase(skill.status.phase);
  const confidencePct = Math.round(skill.status.confidence * 100);
  return (
    <tr class="border-t border-stone-100">
      <td class="px-4 py-2 font-mono text-xs">{skill.actionClass}</td>
      <td class="px-4 py-2 text-right tabular-nums">{confidencePct}%</td>
      <td class="px-4 py-2">
        <PhaseBadge reevePhase={reevePhase} />
      </td>
      <td class="px-4 py-2 font-mono text-xs text-stone-600">
        {labelForPhase(skill.status.phase)}
      </td>
    </tr>
  );
};

const PhaseBadge: FC<{ readonly reevePhase: 1 | 2 | 3 }> = ({ reevePhase }) => {
  const label = `Phase ${reevePhase}`;
  const cls =
    reevePhase === 1
      ? 'bg-stone-200 text-stone-800'
      : reevePhase === 2
        ? 'bg-amber-100 text-amber-900'
        : 'bg-emerald-100 text-emerald-900';
  return <span class={`inline-block px-2 py-0.5 rounded text-xs font-medium ${cls}`}>{label}</span>;
};

function labelForPhase(p: ApprenticePhase): string {
  switch (p) {
    case 'phase_0':
      return 'cold-start';
    case 'phase_1':
      return 'shadow';
    case 'phase_2':
      return 'canary';
    case 'phase_3':
      return 'primary';
    case 'phase_4':
      return 'autonomous';
  }
}

const Anomalies: FC<{ readonly vigil: VigilSection }> = ({ vigil }) => {
  if (vigil.status === 'unreachable') {
    return (
      <section class="mt-8">
        <h2 class="text-lg font-medium mb-3">Anomaly detection</h2>
        <div class="rounded border border-stone-200 bg-white p-4 text-sm text-stone-600">
          Vigil isn't configured for this deployment yet. When it is, drift in operation rates
          (e.g., a sudden spike in LLM timeouts or webhook failures) shows up here.
        </div>
      </section>
    );
  }
  if (vigil.anomalies.length === 0) {
    return (
      <section class="mt-8">
        <h2 class="text-lg font-medium mb-3">Anomaly detection</h2>
        <div class="rounded border border-stone-200 bg-white p-4 text-sm text-stone-600">
          No anomalies detected in the last 24 hours.
        </div>
      </section>
    );
  }
  return (
    <section class="mt-8">
      <h2 class="text-lg font-medium mb-3">Anomaly detection</h2>
      <ul class="space-y-2">
        {vigil.anomalies.map((a) => (
          <li key={a.id} class="rounded border border-amber-300 bg-amber-50 p-3 text-sm">
            <p class="font-medium">
              {a.component}.{a.op}
            </p>
            <p class="text-stone-700">
              Observed {a.observed_value.toFixed(1)} in {a.observed_window} (baseline p95 ={' '}
              {a.baseline_value.toFixed(1)} over {a.baseline_window}) — {a.multiplier.toFixed(1)}×
              baseline.
            </p>
            <p class="text-stone-500 text-xs mt-1">
              detected {new Date(a.detected_at).toLocaleString()}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
};

const RecentActivity: FC<{ readonly stories: readonly Story[] }> = ({ stories }) => {
  if (stories.length === 0) {
    return (
      <section class="mt-8">
        <h2 class="text-lg font-medium mb-3">Recent activity</h2>
        <div class="rounded border border-stone-200 bg-white p-4 text-sm text-stone-600">
          No multi-event conversations in the last 200 events. Activity shows up here once customers
          start interacting and the agent begins drafting.
        </div>
      </section>
    );
  }
  return (
    <section class="mt-8">
      <h2 class="text-lg font-medium mb-3">Recent activity</h2>
      <ul class="space-y-2">
        {stories.map((s) => {
          const r = renderStory(s);
          return (
            <li
              key={s.correlationId ?? `${s.firstEventAt.toISOString()}`}
              class="rounded border border-stone-200 bg-white p-3 text-sm"
            >
              <p class="font-medium">{r.headline}</p>
              {r.details.length > 0 ? (
                <ul class="mt-1 list-inside list-disc text-stone-600">
                  {r.details.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
};
