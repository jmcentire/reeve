// Software-factory PRD-refinement + architecture-agreement CONVERSATION surface
// — the front half of the founder's pipeline (see src/agents/factory-analyst.ts).
//
// Owner-only, no-JS PRG, CSRF-protected — the same conventions as intake.tsx and
// review.tsx. Every action is a server POST form carrying a CSRF token that
// 303-redirects (Post/Redirect/Get) back to the GET view; nothing requires
// client JavaScript. This file composes governed .rv-* components ONLY (it is
// NOT on the pre-migration utility allow-list, so it must stay utility-free like
// review.tsx).
//
// The agent transport is INJECTED (config.transport), exactly like operator
// chat / analyst, so tests pass a scripted transport and NEVER a live API call.
//
// Flow:
//   PRD phase (status intake/needs_info/comprehensive/refining): the owner
//   replies; the factory-analyst asks one clarifying question or declares the
//   PRD well-defined. The DETERMINISTIC gate (via the orchestration in
//   src/factory/prd-architecture-loop.ts) independently decides completeness —
//   the "Propose architecture" affordance only appears once it passes.
//   Architecture phase (status architecture_proposed): the agent's structured
//   proposal is rendered readably; the owner Accepts (locks the spec version →
//   architecture_agreed) or Requests changes (agent revises).
//   Agreed (status architecture_agreed): the locked spec-version lineage is
//   shown; the owner may Amend (re-open) to mint a new version.
//
// Module boundary: web/factory → agents/ + factory/ + persistence/ are all
// sanctioned. Never a direct adapters/ import.

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { FC } from 'hono/jsx';
import { runFactoryAnalystTurn } from '../../agents/factory-analyst.js';
import type { AgentTransport } from '../../agents/runtime.js';
import type {
  FactoryArchitectureDoc,
  FactorySubmissionStatus,
} from '../../domain/factory/types.js';
import type { OperatorId, TenantId } from '../../domain/types.js';
import {
  PrdArchitectureError,
  advanceAfterPrdTurn,
  evaluatePrdReadiness,
  lockAgreedArchitecture,
  openArchitectureProposal,
  reopenArchitecture,
} from '../../factory/prd-architecture-loop.js';
import { logger } from '../../observability/logger.js';
import {
  type FactoryConversationTurnRecord,
  getLatestTurnByKind,
  listConversationTurns,
} from '../../persistence/factory-conversations.js';
import {
  type FactorySpecVersionRecord,
  getLatestSpecVersion,
  listSpecVersions,
} from '../../persistence/factory-spec-versions.js';
import {
  type FactorySubmissionRecord,
  factorySubmissionId,
  getSubmission,
} from '../../persistence/factory-submissions.js';
import { getTenantById } from '../../persistence/tenants.js';
import { readSessionCookie } from '../auth/cookies.js';
import { requireRole } from '../auth/middleware.js';
import {
  Badge,
  Button,
  Callout,
  DataList,
  Page,
  PageHeader,
  Section,
  Table,
  Textarea,
} from '../design/components/index.js';
import { Shell } from '../design/shell.js';
import { factoryCsrfToken, verifyFactoryCsrf } from './csrf.js';

const FACTORY_ROLES = ['owner'] as const;

// Statuses in which the PRD-refinement reply flow is active.
const PRD_PHASE_STATUSES: ReadonlySet<FactorySubmissionStatus> = new Set([
  'intake',
  'needs_info',
  'comprehensive',
  'refining',
]);

export interface FactoryConversationRoutesConfig {
  readonly transport: AgentTransport;
}

function readString(v: FormDataEntryValue | null | undefined): string {
  return v == null ? '' : v.toString();
}

function forbidden(c: Context): Response {
  return c.html(
    '<!doctype html><meta charset="utf-8"><title>Forbidden</title><p>Request rejected.</p>',
    403,
  );
}

interface AuthorizedOwner {
  readonly tenantId: TenantId;
  readonly operatorId: OperatorId;
  readonly operatorName: string;
  readonly role: string;
  readonly rawSession: string;
  readonly submission: FactorySubmissionRecord;
}

// Owner + tenant-scoped (matches the owner-only intake surface). The submission
// is loaded under RLS; a missing submission renders a uniform not-found.
async function authorizeOwner(c: Context, idParam: string): Promise<AuthorizedOwner | Response> {
  const auth = requireRole(c, FACTORY_ROLES);
  if (auth instanceof Response) return auth;
  const raw = readSessionCookie(c);
  if (!raw) return forbidden(c);
  const submission = await getSubmission(auth.tenantId, factorySubmissionId(idParam));
  if (!submission) return c.html(<NotFoundPage />, 404);
  return {
    tenantId: auth.tenantId,
    operatorId: auth.operator.id,
    operatorName: auth.operator.displayName,
    role: auth.operator.role,
    rawSession: raw,
    submission,
  };
}

export function factoryConversationRoutes(config: FactoryConversationRoutesConfig): Hono {
  const app = new Hono();

  // GET the conversation surface.
  app.get('/operator/factory/:id/conversation', async (c) => {
    const authed = await authorizeOwner(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    return c.html(await renderConversation(authed));
  });

  // POST a PRD-phase reply → factory-analyst PRD turn → deterministic gate.
  app.post('/operator/factory/:id/conversation/reply', async (c) => {
    const authed = await authorizeOwner(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return forbidden(c);
    if (!PRD_PHASE_STATUSES.has(authed.submission.status)) {
      return c.html(
        await renderConversation(authed, { error: 'This submission is past PRD refinement.' }),
        422,
      );
    }
    const message = readString(form.get('message')).trim();
    if (message.length === 0) {
      return c.html(
        await renderConversation(authed, { error: 'Type a reply before sending.' }),
        422,
      );
    }
    const tenantName = await resolveTenantName(authed.tenantId);
    try {
      const result = await runFactoryAnalystTurn({
        transport: config.transport,
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        phase: 'prd',
        actor: authed.operatorId,
        operatorMessage: message,
        tenantName,
      });
      await advanceAfterPrdTurn({
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        actor: authed.operatorId,
        kind: result.kind,
        prd: result.prd,
      });
    } catch (err) {
      return handleTurnError(c, authed, err, 'PRD reply');
    }
    return c.redirect(conversationPath(authed.submission.id), 303);
  });

  // POST propose (or amend) architecture → factory-analyst architecture turn.
  app.post('/operator/factory/:id/conversation/propose-architecture', async (c) => {
    const authed = await authorizeOwner(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return forbidden(c);

    const status = authed.submission.status;
    if (status === 'architecture_agreed') {
      // Amend path: re-open the agreed architecture so a fresh proposal + accept
      // mints a NEW spec version.
      await reopenArchitecture({
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        actor: authed.operatorId,
      });
    } else {
      // Initial proposal path: the PRD must be ready (gate passed) first.
      const readiness = await evaluatePrdReadiness(authed.tenantId, authed.submission.id);
      if (!readiness.ready) {
        return c.html(
          await renderConversation(authed, {
            error:
              'The PRD is not ready yet — keep refining until the agent declares it well-defined and the comprehensiveness gate passes.',
          }),
          422,
        );
      }
    }

    const feedback = readString(form.get('message')).trim();
    const tenantName = await resolveTenantName(authed.tenantId);
    try {
      const result = await runFactoryAnalystTurn({
        transport: config.transport,
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        phase: 'architecture',
        actor: authed.operatorId,
        ...(feedback.length > 0 ? { operatorMessage: feedback } : {}),
        tenantName,
      });
      if (result.kind !== 'architecture_proposal') {
        return c.html(
          await renderConversation(authed, {
            error: 'The agent did not produce an architecture proposal. Try again.',
          }),
          422,
        );
      }
      await openArchitectureProposal({
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        actor: authed.operatorId,
      });
    } catch (err) {
      return handleTurnError(c, authed, err, 'architecture proposal');
    }
    return c.redirect(conversationPath(authed.submission.id), 303);
  });

  // POST request changes on a proposed architecture → agent revises.
  app.post('/operator/factory/:id/conversation/request-changes', async (c) => {
    const authed = await authorizeOwner(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return forbidden(c);
    if (authed.submission.status !== 'architecture_proposed') {
      return c.html(
        await renderConversation(authed, { error: 'No architecture is proposed to change.' }),
        422,
      );
    }
    const feedback = readString(form.get('feedback')).trim();
    if (feedback.length === 0) {
      return c.html(
        await renderConversation(authed, { error: 'Describe the changes you need.' }),
        422,
      );
    }
    const tenantName = await resolveTenantName(authed.tenantId);
    try {
      const result = await runFactoryAnalystTurn({
        transport: config.transport,
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        phase: 'architecture',
        actor: authed.operatorId,
        operatorMessage: feedback,
        tenantName,
      });
      if (result.kind === 'architecture_proposal') {
        await openArchitectureProposal({
          tenantId: authed.tenantId,
          submissionId: authed.submission.id,
          actor: authed.operatorId,
        });
      }
    } catch (err) {
      return handleTurnError(c, authed, err, 'architecture revision');
    }
    return c.redirect(conversationPath(authed.submission.id), 303);
  });

  // POST accept the proposed architecture → lock the spec version.
  app.post('/operator/factory/:id/conversation/accept', async (c) => {
    const authed = await authorizeOwner(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return forbidden(c);
    try {
      await lockAgreedArchitecture({
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        actor: authed.operatorId,
      });
    } catch (err) {
      if (err instanceof PrdArchitectureError) {
        return c.html(await renderConversation(authed, { error: acceptErrorMessage(err) }), 422);
      }
      throw err;
    }
    return c.redirect(conversationPath(authed.submission.id), 303);
  });

  return app;
}

function conversationPath(id: FactorySubmissionRecord['id']): string {
  return `/operator/factory/${id}/conversation`;
}

async function resolveTenantName(tenantId: TenantId): Promise<string> {
  const tenant = await getTenantById(tenantId);
  return tenant?.name ?? 'your business';
}

function handleTurnError(
  c: Context,
  authed: AuthorizedOwner,
  err: unknown,
  label: string,
): Promise<Response> {
  if (err instanceof PrdArchitectureError) {
    return renderConversation(authed, { error: acceptErrorMessage(err) }).then((el) =>
      c.html(el, 422),
    );
  }
  logger.error(
    {
      submissionId: authed.submission.id,
      tenantId: authed.tenantId,
      err: err instanceof Error ? err.message : String(err),
    },
    `factory-conversation: ${label} turn failed`,
  );
  return renderConversation(authed, {
    error: 'Something went wrong handling that turn. Please try again.',
  }).then((el) => c.html(el, 500));
}

function acceptErrorMessage(err: PrdArchitectureError): string {
  switch (err.code) {
    case 'prd-not-ready':
      return 'The PRD is not complete enough yet — keep refining until the comprehensiveness gate passes.';
    case 'no-architecture-proposal':
      return 'There is no architecture proposal to act on yet.';
    case 'wrong-status':
      return 'This action is not available in the submission’s current state.';
    case 'no-op-amendment':
      return 'Nothing changed in the architecture — there is no new version to lock.';
    default:
      return 'That action could not be completed.';
  }
}

// =====================================================================
// Render
// =====================================================================

interface RenderExtras {
  readonly error?: string;
}

async function renderConversation(authed: AuthorizedOwner, extras: RenderExtras = {}) {
  const { tenantId, submission } = authed;
  const [turns, prdSummaryTurn, archTurn, readiness, specHead, specVersions] = await Promise.all([
    listConversationTurns(tenantId, submission.id),
    getLatestTurnByKind(tenantId, submission.id, 'prd_summary'),
    getLatestTurnByKind(tenantId, submission.id, 'architecture_proposal'),
    evaluatePrdReadiness(tenantId, submission.id),
    getLatestSpecVersion(tenantId, submission.id),
    listSpecVersions(tenantId, submission.id),
  ]);
  return (
    <ConversationPage
      submission={submission}
      role={authed.role}
      csrf={factoryCsrfToken(authed.rawSession)}
      turns={turns}
      latestArchitecture={archTurn}
      prdReady={readiness.ready}
      hasPrdSummary={prdSummaryTurn !== null}
      specHead={specHead}
      specVersions={specVersions}
      error={extras.error}
    />
  );
}

const ConvShell: FC<{ readonly title: string; readonly children?: unknown }> = ({
  title,
  children,
}) => (
  <Shell title={title} htmx={false} head={<meta name="robots" content="noindex,nofollow" />}>
    {children as never}
  </Shell>
);

const STATUS_LABELS: Readonly<Record<string, string>> = {
  intake: 'Intake',
  needs_info: 'Needs info',
  comprehensive: 'PRD complete',
  refining: 'Refining the PRD',
  architecture_proposed: 'Architecture proposed',
  architecture_agreed: 'Architecture agreed — spec locked',
};

const ConversationPage: FC<{
  readonly submission: FactorySubmissionRecord;
  readonly role: string;
  readonly csrf: string;
  readonly turns: readonly FactoryConversationTurnRecord[];
  readonly latestArchitecture: FactoryConversationTurnRecord | null;
  readonly prdReady: boolean;
  readonly hasPrdSummary: boolean;
  readonly specHead: FactorySpecVersionRecord | null;
  readonly specVersions: readonly FactorySpecVersionRecord[];
  readonly error?: string | undefined;
}> = ({
  submission,
  role,
  csrf,
  turns,
  latestArchitecture,
  prdReady,
  specHead,
  specVersions,
  error,
}) => {
  const status = submission.status;
  const inPrdPhase = PRD_PHASE_STATUSES.has(status);
  const architecture = parseArchitecturePayload(latestArchitecture);
  return (
    <ConvShell title={`Refine — ${submission.title ?? 'submission'}`}>
      <PageHeader
        brand="Reeve"
        title="Refine &amp; agree"
        context={submission.title ?? '(untitled submission)'}
        role={role}
      />
      <Page>
        {error !== undefined ? (
          <Callout tone="danger" title="This action was not accepted">
            <p>{error}</p>
          </Callout>
        ) : null}

        <Callout tone="info" title={STATUS_LABELS[status] ?? status}>
          <p>{stageBlurb(status, prdReady)}</p>
        </Callout>

        <ThreadSection turns={turns} />

        {status === 'architecture_proposed' && architecture !== null ? (
          <ArchitectureSection architecture={architecture} />
        ) : null}

        {status === 'architecture_agreed' ? (
          <AgreedSection
            specHead={specHead}
            specVersions={specVersions}
            architecture={architecture}
          />
        ) : null}

        <ActionsSection
          submission={submission}
          csrf={csrf}
          inPrdPhase={inPrdPhase}
          prdReady={prdReady}
        />

        <p>
          <a class="rv-back-link" href={`/operator/factory/${submission.id}`}>
            <span aria-hidden="true">{'← '}</span>Back to submission
          </a>
        </p>
      </Page>
    </ConvShell>
  );
};

function stageBlurb(status: FactorySubmissionStatus, prdReady: boolean): string {
  if (status === 'architecture_agreed') {
    return 'You agreed the architecture. The spec (PRD + architecture) is locked and content-addressed; the system can build from it. You can amend it below to mint a new version.';
  }
  if (status === 'architecture_proposed') {
    return 'The agent proposed an architecture. Review it, then accept to lock the spec — or request changes.';
  }
  if (prdReady) {
    return 'The PRD passed the deterministic comprehensiveness gate. You can propose an architecture, or keep refining.';
  }
  return 'Reply to the agent to refine the PRD. It will ask one clarifying question at a time, then declare the PRD well-defined once the codified gate is satisfied.';
}

const ThreadSection: FC<{ readonly turns: readonly FactoryConversationTurnRecord[] }> = ({
  turns,
}) => (
  <Section
    id="thread"
    title="Conversation"
    description="The full refinement thread. The agent asks one question at a time, then declares the PRD well-defined."
  >
    {turns.length === 0 ? (
      <p>No messages yet. Say what you want to build and the agent will start refining it.</p>
    ) : (
      <ol>
        {turns.map((t) => (
          <li key={t.id}>
            <ThreadTurn turn={t} />
          </li>
        ))}
      </ol>
    )}
  </Section>
);

const ROLE_BADGE_TONE: Readonly<Record<string, 'brand' | 'neutral' | 'info'>> = {
  operator: 'brand',
  agent: 'info',
  system: 'neutral',
};

const ThreadTurn: FC<{ readonly turn: FactoryConversationTurnRecord }> = ({ turn }) => {
  const suggestions = turn.turnKind === 'question' ? readStringArray(turn.payload.suggestions) : [];
  return (
    <div>
      <p>
        <Badge tone={ROLE_BADGE_TONE[turn.role] ?? 'neutral'}>{turn.role}</Badge>
      </p>
      <p>{turn.content}</p>
      {suggestions.length > 0 ? (
        <ul>
          {suggestions.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
};

const ArchitectureSection: FC<{ readonly architecture: FactoryArchitectureDoc }> = ({
  architecture,
}) => (
  <Section
    id="architecture"
    title="Proposed architecture"
    description="The agent's proposal, in plain language. Accept to lock the spec, or request changes below."
  >
    <p>{architecture.overview}</p>

    <Table
      caption="Module surfaces"
      columns={[
        { key: 'name', label: 'Surface' },
        { key: 'disposition', label: 'Composes vs new' },
        { key: 'description', label: 'What it does' },
      ]}
      rows={architecture.moduleSurfaces.map((s, i) => ({
        key: `surface-${i}`,
        cells: {
          name: s.name,
          disposition:
            s.disposition === 'new' ? (
              <Badge tone="warning">new</Badge>
            ) : (
              <Badge tone="neutral">composed</Badge>
            ),
          description: s.description,
        },
      }))}
      emptyLabel="No surfaces named."
    />

    {architecture.dataModelDeltas.length > 0 ? (
      <Table
        caption="Data-model deltas"
        columns={[
          { key: 'change', label: 'Change' },
          { key: 'detail', label: 'Detail' },
        ]}
        rows={architecture.dataModelDeltas.map((d, i) => ({
          key: `delta-${i}`,
          cells: { change: d.change, detail: d.detail },
        }))}
      />
    ) : null}

    {architecture.integrations.length > 0 ? (
      <Table
        caption="Integrations"
        columns={[
          { key: 'name', label: 'Integration' },
          { key: 'detail', label: 'Detail' },
        ]}
        rows={architecture.integrations.map((i2, i) => ({
          key: `intg-${i}`,
          cells: { name: i2.name, detail: i2.detail },
        }))}
      />
    ) : null}

    {architecture.risks.length > 0 ? (
      <Table
        caption="Risks"
        columns={[
          { key: 'risk', label: 'Risk' },
          { key: 'mitigation', label: 'Mitigation' },
        ]}
        rows={architecture.risks.map((r, i) => ({
          key: `risk-${i}`,
          cells: { risk: r.risk, mitigation: r.mitigation },
        }))}
      />
    ) : null}
  </Section>
);

const AgreedSection: FC<{
  readonly specHead: FactorySpecVersionRecord | null;
  readonly specVersions: readonly FactorySpecVersionRecord[];
  readonly architecture: FactoryArchitectureDoc | null;
}> = ({ specHead, specVersions, architecture }) => (
  <Section
    id="agreed"
    title="Agreed spec"
    description="The locked spec is PRD + agreed architecture, content-addressed. A post-lock amendment mints a new version linked to its parent."
  >
    {specHead !== null ? (
      <DataList
        entries={[
          { term: 'Version', value: String(specHead.version), mono: true },
          { term: 'Spec digest', value: specHead.digest, mono: true },
          { term: 'Parent digest', value: specHead.parentDigest ?? '— (genesis)', mono: true },
        ]}
      />
    ) : (
      <Callout tone="caution" title="No locked spec">
        <p>No spec version is recorded yet.</p>
      </Callout>
    )}

    {specVersions.length > 1 ? (
      <Table
        caption="Spec version lineage"
        columns={[
          { key: 'version', label: 'Version' },
          { key: 'digest', label: 'Digest' },
          { key: 'parent', label: 'Parent' },
        ]}
        rows={specVersions.map((v) => ({
          key: `v-${v.version}`,
          cells: {
            version: String(v.version),
            digest: v.digest.slice(0, 16),
            parent: v.parentDigest ? v.parentDigest.slice(0, 16) : '—',
          },
        }))}
      />
    ) : null}

    {architecture !== null ? <ArchitectureSection architecture={architecture} /> : null}
  </Section>
);

const ActionsSection: FC<{
  readonly submission: FactorySubmissionRecord;
  readonly csrf: string;
  readonly inPrdPhase: boolean;
  readonly prdReady: boolean;
}> = ({ submission, csrf, inPrdPhase, prdReady }) => {
  const base = `/operator/factory/${submission.id}/conversation`;
  const status = submission.status;
  return (
    <Section
      id="actions"
      title="Your move"
      description="Everything here works with JavaScript off."
    >
      {inPrdPhase ? (
        <form method="post" action={`${base}/reply`}>
          <input type="hidden" name="csrf" value={csrf} />
          <Textarea
            id="message"
            name="message"
            label="Reply to the agent"
            placeholder="Answer the question, or add detail about what you want to build."
            rows={4}
            required
          />
          <Button type="submit" variant="primary">
            Send reply
          </Button>
        </form>
      ) : null}

      {inPrdPhase && prdReady ? (
        <form method="post" action={`${base}/propose-architecture`}>
          <input type="hidden" name="csrf" value={csrf} />
          <Button type="submit" variant="primary">
            Propose architecture
          </Button>
        </form>
      ) : null}

      {status === 'architecture_proposed' ? (
        <>
          <form method="post" action={`${base}/accept`}>
            <input type="hidden" name="csrf" value={csrf} />
            <Button type="submit" variant="primary">
              Accept architecture &amp; lock spec
            </Button>
          </form>
          <form method="post" action={`${base}/request-changes`}>
            <input type="hidden" name="csrf" value={csrf} />
            <Textarea
              id="feedback"
              name="feedback"
              label="Request changes"
              placeholder="Describe what you want changed in the architecture."
              rows={4}
            />
            <Button type="submit" variant="danger">
              Request changes
            </Button>
          </form>
        </>
      ) : null}

      {status === 'architecture_agreed' ? (
        <form method="post" action={`${base}/propose-architecture`}>
          <input type="hidden" name="csrf" value={csrf} />
          <Textarea
            id="message"
            name="message"
            label="Amend the architecture (optional note)"
            placeholder="What should change? Leave blank to have the agent re-propose from scratch."
            rows={3}
          />
          <Button type="submit" variant="secondary">
            Amend architecture (mints a new version)
          </Button>
        </form>
      ) : null}
    </Section>
  );
};

const NotFoundPage: FC = () => (
  <ConvShell title="Not found">
    <Page>
      <p>No submission is available at this address.</p>
    </Page>
  </ConvShell>
);

// ── payload readers ──────────────────────────────────────────────────────────

function readStringArray(v: unknown): readonly string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string');
}

// The architecture payload stored on the latest architecture_proposal turn,
// coerced back to the typed doc for rendering. Returns null when absent/malformed.
function parseArchitecturePayload(
  turn: FactoryConversationTurnRecord | null,
): FactoryArchitectureDoc | null {
  if (!turn) return null;
  const p = turn.payload as Partial<FactoryArchitectureDoc> | undefined;
  if (!p || typeof p.overview !== 'string') return null;
  return {
    overview: p.overview,
    moduleSurfaces: Array.isArray(p.moduleSurfaces) ? p.moduleSurfaces : [],
    dataModelDeltas: Array.isArray(p.dataModelDeltas) ? p.dataModelDeltas : [],
    integrations: Array.isArray(p.integrations) ? p.integrations : [],
    risks: Array.isArray(p.risks) ? p.risks : [],
  };
}
