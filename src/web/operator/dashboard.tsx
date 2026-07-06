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
import type { Child, FC } from 'hono/jsx';
import {
  ApprenticeError,
  type ApprenticePhase,
  type SkillStatus,
  getApprenticeClient,
} from '../../apprentice/index.js';
import { type Story, correlateRecentStories } from '../../chronicler/correlate.js';
import { renderStory } from '../../chronicler/render.js';
import type { OperatorRole, TenantId } from '../../domain/types.js';
import { mapApprenticePhaseToReevePhase } from '../../hypervisor/phase.js';
import { logger } from '../../observability/logger.js';
import { type VigilAnomaly, listVigilAnomalies } from '../../observability/vigil/client.js';
import { requireAuth } from '../auth/middleware.js';
import {
  Badge,
  type BadgeTone,
  Callout,
  Card,
  EmptyState,
  Nav,
  type NavItem,
  Page,
  PageHeader,
  Section,
  Table,
} from '../design/components/index.js';
import { Shell } from '../design/shell.js';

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
//
// Zen-Garden (plan 05): server-rendered semantic landmarks (header / main /
// section / nav) composed entirely from the .rv-* Dispatch component library —
// ZERO Tailwind utilities, no raw hex, no inline style. No JavaScript is
// required to render or navigate; the notification bell is the one htmx
// enhancement (it hydrates its own region and the page is complete without it).

interface DashboardProps {
  readonly operatorName: string;
  readonly operatorRole: OperatorRole;
  readonly skills: readonly TenantSkill[];
  readonly apprenticeReachable: boolean;
  readonly stories: readonly Story[];
  readonly vigil: VigilSection;
}

export const DashboardPage: FC<DashboardProps> = (props) => (
  <Shell title="Reeve — Dashboard" htmx="1.9.10">
    <PageHeader
      brand="Reeve"
      title={`Good morning, ${props.operatorName}.`}
      context="Here's how Reeve has been agreeing with you lately."
      role={formatRole(props.operatorRole)}
    />
    <Page>
      {/* Preserved verbatim: the htmx-hydrated notification bell. Progressive
          enhancement only — the dashboard renders fully without it. */}
      <div
        id="dashboard-bell"
        hx-get="/operator/notifications/bell"
        hx-trigger="load, every 30s"
        hx-swap="innerHTML"
      />
      <SkillsSection skills={props.skills} apprenticeReachable={props.apprenticeReachable} />
      <RecentActivity stories={props.stories} />
      <Anomalies vigil={props.vigil} />
      <Nav items={operatorLinks(props.operatorRole)} label="Operator sections" />
    </Page>
  </Shell>
);

/** `read_only` → `Read Only`; a display label for the header's role chip. */
function formatRole(role: OperatorRole): string {
  return role
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

// The operator's section navigation — real <a> links (no JS). Two front-door
// surfaces lead the list: "To Do" (the review queue — everything awaiting the
// operator's call) and "Talk to Reeve" (the general operator↔agent chat). The
// rest are gated to the roles whose route actually admits them, so no operator
// is shown a section that would 403 them (no dead-end links): review-queue /
// chat / tickets / settings admit every role; customers / audit-chain / team /
// public-profile / integrations / roles are owner-only. The retired surfaces —
// Witness inbox, Notifications, and Analyst — are intentionally absent: Witness
// and Notifications fold into To Do, and Analyst folds into Talk to Reeve (its
// finance hat answers financial questions). The route handlers remain the
// authority; this just keeps the nav honest.
function operatorLinks(role: OperatorRole): NavItem[] {
  const isOwner = role === 'owner';
  const items: NavItem[] = [
    { label: 'To Do', href: '/operator/review-queue' },
    { label: 'Talk to Reeve', href: '/operator/chat' },
    { label: 'Tickets', href: '/operator/tickets' },
  ];
  if (isOwner) {
    items.push({ label: 'Customers', href: '/operator/customers' });
    items.push({ label: 'Audit chain', href: '/operator/audit-chain' });
  }
  items.push({ label: 'Settings', href: '/operator/settings' });
  if (isOwner) {
    items.push({ label: 'Team', href: '/operator/team' });
    items.push({ label: 'Public profile', href: '/operator/settings/public-profile' });
    items.push({ label: 'Integrations', href: '/operator/integrations' });
    items.push({ label: 'Roles', href: '/operator/roles' });
  }
  return items;
}

const SkillsSection: FC<{
  readonly skills: readonly TenantSkill[];
  readonly apprenticeReachable: boolean;
}> = ({ skills, apprenticeReachable }) => (
  <Section
    id="skills"
    title="Agreement by action class"
    description="How often Reeve's drafts match what you approve, per action class."
  >
    <SkillsBody skills={skills} apprenticeReachable={apprenticeReachable} />
  </Section>
);

const SkillsBody: FC<{
  readonly skills: readonly TenantSkill[];
  readonly apprenticeReachable: boolean;
}> = ({ skills, apprenticeReachable }) => {
  if (!apprenticeReachable) {
    return (
      <Callout tone="caution" title="Phase tracking offline.">
        Reeve can't reach the apprentice service right now, so the per-skill correlation table is
        empty. The review queue still works the same — every action queues for your review. Phase
        tracking will resume automatically when the service is back.
      </Callout>
    );
  }
  if (skills.length === 0) {
    return (
      <EmptyState
        title="No correlation data yet."
        description="Once the receptionist has drafted a few actions and you've approved or edited them, this table fills in. Each action class earns its own phase progression independently."
      />
    );
  }
  return (
    <Table
      caption="Per-action-class agreement and phase progression."
      columns={[
        { key: 'actionClass', label: 'Action class' },
        { key: 'agreement', label: 'Agreement', numeric: true },
        { key: 'reevePhase', label: 'Reeve phase' },
        { key: 'apprenticePhase', label: 'Apprentice phase' },
      ]}
      rows={skills.map((skill) => {
        const reevePhase = mapApprenticePhaseToReevePhase(skill.status.phase);
        const confidencePct = Math.round(skill.status.confidence * 100);
        return {
          key: skill.actionClass,
          cells: {
            actionClass: skill.actionClass,
            agreement: `${confidencePct}%`,
            reevePhase: <Badge tone={phaseTone(reevePhase)}>{`Phase ${reevePhase}`}</Badge>,
            apprenticePhase: labelForPhase(skill.status.phase),
          },
        };
      })}
    />
  );
};

/** Reeve phase → the status Badge tone (1 neutral, 2 held/warning, 3 approved). */
function phaseTone(reevePhase: 1 | 2 | 3): BadgeTone {
  if (reevePhase === 1) return 'neutral';
  if (reevePhase === 2) return 'warning';
  return 'positive';
}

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

const RecentActivity: FC<{ readonly stories: readonly Story[] }> = ({ stories }) => {
  let body: Child;
  if (stories.length === 0) {
    body = (
      <EmptyState
        title="No recent conversations."
        description="No multi-event conversations in the last 200 events. Activity shows up here once customers start interacting and the agent begins drafting."
      />
    );
  } else {
    body = stories.map((s) => {
      const r = renderStory(s);
      return (
        <Card title={r.headline} key={s.correlationId ?? s.firstEventAt.toISOString()}>
          {r.details.length > 0 ? (
            <ul>
              {r.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          ) : null}
        </Card>
      );
    });
  }
  return (
    <Section id="recent-activity" title="Recent activity">
      {body}
    </Section>
  );
};

const Anomalies: FC<{ readonly vigil: VigilSection }> = ({ vigil }) => {
  let body: Child;
  if (vigil.status === 'unreachable') {
    body = (
      <Card>
        Vigil isn't configured for this deployment yet. When it is, drift in operation rates (e.g.,
        a sudden spike in LLM timeouts or webhook failures) shows up here.
      </Card>
    );
  } else if (vigil.anomalies.length === 0) {
    body = (
      <EmptyState
        title="No anomalies in the last 24 hours."
        description="Drift in operation rates (e.g., a sudden spike in LLM timeouts or webhook failures) surfaces here when Vigil detects it."
      />
    );
  } else {
    body = vigil.anomalies.map((a) => (
      <Card title={`${a.component}.${a.op}`} key={a.id}>
        <p>
          Observed {a.observed_value.toFixed(1)} in {a.observed_window} (baseline p95 ={' '}
          {a.baseline_value.toFixed(1)} over {a.baseline_window}) — {a.multiplier.toFixed(1)}×
          baseline.
        </p>
        <p>detected {new Date(a.detected_at).toLocaleString()}</p>
      </Card>
    ));
  }
  return (
    <Section id="anomalies" title="Anomaly detection">
      {body}
    </Section>
  );
};
