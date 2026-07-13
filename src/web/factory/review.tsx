// Software-factory Phase 4 review + gated-merge surface (plan 06 Phase 4 item 1;
// founder direction 2026-07-01 decision 28affc60f6e2).
//
// THE SUBMITTER approves. For a submission whose module has been generated +
// verified (a genesis SoD manifest exists) and demo-provisioned, the SUBMITTER
// (owner-authenticated, and the operator who submitted it) sees:
//   - the capability declaration (module id / tier / declared action categories /
//     whether it is consequential / required approvers);
//   - a fresh, working DEMO LINK to test it live before accepting;
//   - the four hermetic gate outcomes from the evidence manifest;
//   - the live merge-gate decision (would it promote? if not, why);
//   - and the actions: APPROVE, REQUEST CHANGES (feedback), the AUTO-MERGE
//     toggle, and — when auto-merge is OFF and the gate allows — an explicit
//     PROMOTE.
//
// AUTH (uniform, fail-closed): owner role AND submittedBy == this operator, else
// the SAME 403 as a missing submission — the surface never reveals whether a
// submission exists for another operator. No client JS required: every action is
// a server POST form carrying a CSRF token; approve/request-changes/promote/
// toggle are PRG (303 → GET). The demo-link mint is the ONE non-redirect action:
// it renders the page with the one-time link inline (a redirect would leak the
// bearer token into the URL / logs — see demo.tsx).
//
// Module boundary: web/factory → factory/ is the sanctioned direction; the
// merge DECISION + approval RECORDING live in factory/ (merge-executor), never
// in this view. This file composes governed .rv-* components only (no utility
// classes — it is NOT on the pre-migration allow-list and must stay clean).

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { FC } from 'hono/jsx';
import { loadEnv } from '../../config/env.js';
import type { TenantId } from '../../domain/types.js';
import { mintDemoLink } from '../../factory/demo/link.js';
import type { FactorySodManifest } from '../../factory/evidence-manifest.js';
import {
  FactoryApprovalError,
  executePromotion,
  previewMergeDecision,
  recordSubmitterApproval,
  requestChanges,
} from '../../factory/merge-executor.js';
import {
  type MergeDecision,
  isConsequential,
  requiredApproverCount,
} from '../../factory/merge-gate.js';
import { logger } from '../../observability/logger.js';
import {
  type FactoryDemoRecord,
  findDemoBySubmission,
  refreshDemoLink,
} from '../../persistence/factory-demos.js';
import {
  type FactoryModuleManifestRecord,
  getLatestManifest,
} from '../../persistence/factory-module-manifests.js';
import {
  type FactorySubmissionRecord,
  factorySubmissionId,
  getSubmission,
  setAutoMerge,
} from '../../persistence/factory-submissions.js';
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

function readString(v: FormDataEntryValue | null | undefined): string {
  return v == null ? '' : v.toString();
}

// The single rejection path: owner-but-not-submitter and not-found both take
// this so the surface never distinguishes them.
function rejected(c: Context): Response {
  return c.html(
    '<!doctype html><meta charset="utf-8"><title>Forbidden</title><p>Request rejected.</p>',
    403,
  );
}

interface AuthorizedSubmitter {
  readonly tenantId: TenantId;
  readonly operatorId: string;
  readonly operatorEmail: string;
  readonly operatorName: string;
  readonly role: string;
  readonly rawSession: string;
  readonly submission: FactorySubmissionRecord;
}

// Resolve owner + submitter, or return the uniform 403/redirect Response. The
// submission is loaded under RLS (tenant-scoped); submittedBy must equal this
// operator's id.
async function authorizeSubmitter(
  c: Context,
  idParam: string,
): Promise<AuthorizedSubmitter | Response> {
  const auth = requireRole(c, FACTORY_ROLES);
  if (auth instanceof Response) return auth;
  const raw = readSessionCookie(c);
  if (!raw) return rejected(c);
  const id = factorySubmissionId(idParam);
  const submission = await getSubmission(auth.tenantId, id);
  if (!submission || submission.submittedBy !== auth.operator.id) {
    return rejected(c);
  }
  return {
    tenantId: auth.tenantId,
    operatorId: auth.operator.id,
    operatorEmail: auth.operator.email,
    operatorName: auth.operator.displayName,
    role: auth.operator.role,
    rawSession: raw,
    submission,
  };
}

// The submission statuses at which the submitter may still act on the module.
const ACTIONABLE_STATUSES: ReadonlySet<string> = new Set([
  'comprehensive',
  'generating',
  'in_demo',
  'approved',
  'changes_requested',
]);

export function factoryReviewRoutes(): Hono {
  const app = new Hono();

  // GET the review + gated-merge surface.
  app.get('/operator/factory/:id/merge', async (c) => {
    const authed = await authorizeSubmitter(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    return c.html(await renderReview(authed));
  });

  // POST approve — record the submitter's approval; auto-promote if the toggle
  // is ON. PRG back to GET.
  app.post('/operator/factory/:id/merge/approve', async (c) => {
    const authed = await authorizeSubmitter(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return rejected(c);

    try {
      await recordSubmitterApproval({
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        approverIdentity: authed.operatorEmail,
        actor: authed.operatorId,
        reviewedDigest: readString(form.get('reviewed_digest')) || undefined,
      });
    } catch (err) {
      if (err instanceof FactoryApprovalError) {
        return c.html(await renderReview(authed, { error: approvalErrorMessage(err) }), 422);
      }
      throw err;
    }

    // Auto-merge: once approved AND the toggle is on, run the gate immediately.
    const updated = await getSubmission(authed.tenantId, authed.submission.id);
    if (updated?.autoMerge) {
      await executePromotion({
        tenantId: authed.tenantId,
        submissionId: authed.submission.id,
        actor: authed.operatorId,
      });
    }
    return c.redirect(`/operator/factory/${authed.submission.id}/merge`, 303);
  });

  // POST request changes — record feedback + transition to changes_requested.
  app.post('/operator/factory/:id/merge/request-changes', async (c) => {
    const authed = await authorizeSubmitter(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return rejected(c);
    const feedback = readString(form.get('feedback')).trim();
    if (feedback.length === 0) {
      return c.html(
        await renderReview(authed, { error: 'Describe the changes you need before submitting.' }),
        422,
      );
    }
    await requestChanges({
      tenantId: authed.tenantId,
      submissionId: authed.submission.id,
      feedback,
      actor: authed.operatorId,
    });
    return c.redirect(`/operator/factory/${authed.submission.id}/merge`, 303);
  });

  // POST explicit promote — only meaningful when auto-merge is OFF. Consults the
  // gate; DENY refuses (the GET preview then shows why).
  app.post('/operator/factory/:id/merge/promote', async (c) => {
    const authed = await authorizeSubmitter(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return rejected(c);
    await executePromotion({
      tenantId: authed.tenantId,
      submissionId: authed.submission.id,
      actor: authed.operatorId,
    });
    return c.redirect(`/operator/factory/${authed.submission.id}/merge`, 303);
  });

  // POST toggle auto-merge.
  app.post('/operator/factory/:id/merge/auto-merge', async (c) => {
    const authed = await authorizeSubmitter(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return rejected(c);
    const enabled = readString(form.get('enabled')) === 'true';
    await setAutoMerge(authed.tenantId, authed.submission.id, enabled, authed.operatorId);
    return c.redirect(`/operator/factory/${authed.submission.id}/merge`, 303);
  });

  // POST mint a fresh demo link. Renders inline (NOT a redirect) so the one-time
  // bearer token is shown once and never rides in a redirect URL.
  app.post('/operator/factory/:id/merge/demo-link', async (c) => {
    const authed = await authorizeSubmitter(c, c.req.param('id'));
    if (authed instanceof Response) return authed;
    const form = await c.req.formData();
    if (!verifyFactoryCsrf(authed.rawSession, readString(form.get('csrf')))) return rejected(c);

    const demo = await findDemoBySubmission(authed.tenantId, authed.submission.id);
    if (!demo || demo.demoTenantRef === null || demo.status !== 'active') {
      return c.html(
        await renderReview(authed, { error: 'No live demo is available to link to.' }),
        422,
      );
    }
    const minted = mintDemoLink({
      baseUrl: loadEnv().REEVE_BASE_URL,
      ownerTenantId: authed.tenantId,
      demoTenantRef: demo.demoTenantRef,
    });
    const refreshed = await refreshDemoLink(authed.tenantId, demo.id, {
      url: minted.url,
      tokenHash: minted.tokenHash,
      expiresAt: minted.expiresAt,
      actor: authed.operatorId,
    });
    if (!refreshed) {
      return c.html(await renderReview(authed, { error: 'The demo is no longer live.' }), 422);
    }
    logger.info(
      { tenantId: authed.tenantId, submissionId: authed.submission.id, demoId: demo.id },
      'factory-review: fresh demo link minted',
    );
    return c.html(await renderReview(authed, { freshDemoUrl: minted.fullUrl }));
  });

  return app;
}

function approvalErrorMessage(err: FactoryApprovalError): string {
  switch (err.code) {
    case 'no-genesis-manifest':
      return 'This module has not been generated and verified yet, so it cannot be approved.';
    case 'manifest-digest-mismatch':
      return 'The recorded evidence for this module failed its integrity check. Approval is blocked.';
    case 'already-approved':
      return 'You have already approved this module.';
    case 'approver-rejected':
      return 'Your identity is not permitted to approve this module.';
    default:
      return 'This module could not be approved.';
  }
}

// =====================================================================
// Render
// =====================================================================

interface RenderExtras {
  readonly error?: string;
  readonly freshDemoUrl?: string;
}

async function renderReview(authed: AuthorizedSubmitter, extras: RenderExtras = {}) {
  const { tenantId, submission } = authed;
  const [demo, head, decision] = await Promise.all([
    findDemoBySubmission(tenantId, submission.id),
    getLatestManifest(tenantId, submission.id),
    previewMergeDecision({ tenantId, submissionId: submission.id }),
  ]);

  return (
    <ReviewPage
      submission={submission}
      role={authed.role}
      csrf={factoryCsrfToken(authed.rawSession)}
      demo={demo}
      head={head}
      decision={decision}
      error={extras.error}
      freshDemoUrl={extras.freshDemoUrl}
    />
  );
}

const GATE_LABELS: Readonly<Record<string, string>> = {
  'check-additive-only': 'Additive-only (zero core files touched)',
  'validate-manifest': 'Manifest validation',
  tests: 'Tests',
  build: 'Build',
};

const ReviewShell: FC<{ readonly title: string; readonly children?: unknown }> = ({
  title,
  children,
}) => (
  <Shell title={title} htmx={false} head={<meta name="robots" content="noindex,nofollow" />}>
    {children as never}
  </Shell>
);

const ReviewPage: FC<{
  readonly submission: FactorySubmissionRecord;
  readonly role: string;
  readonly csrf: string;
  readonly demo: FactoryDemoRecord | null;
  readonly head: FactoryModuleManifestRecord | null;
  readonly decision: MergeDecision;
  readonly error?: string | undefined;
  readonly freshDemoUrl?: string | undefined;
}> = ({ submission, role, csrf, demo, head, decision, error, freshDemoUrl }) => {
  const manifest = head?.manifest ?? null;
  const merged = submission.status === 'merged';
  const actionable = ACTIONABLE_STATUSES.has(submission.status);
  const canAct = actionable && manifest !== null && !merged;

  return (
    <ReviewShell title={`Review — ${submission.title ?? 'submission'}`}>
      <PageHeader
        brand="Reeve"
        title="Review &amp; merge"
        context={submission.title ?? '(untitled submission)'}
        role={role}
      />
      <Page>
        {error !== undefined ? (
          <Callout tone="danger" title="This action was not accepted">
            <p>{error}</p>
          </Callout>
        ) : null}

        {merged ? (
          <Callout tone="positive" title="Promoted">
            <p>
              This module was approved and passed the Segregation-of-Duties merge gate. It is
              promotion-eligible and enters the CI/CD pipeline.
            </p>
          </Callout>
        ) : null}

        <StatusBanner status={submission.status} decision={decision} />

        {manifest !== null ? (
          <CapabilitySection manifest={manifest} head={head} submission={submission} />
        ) : (
          <Callout tone="caution" title="Not ready for review">
            <p>
              This submission does not yet have a generated, verified module manifest. It becomes
              reviewable once the factory has produced the module and recorded its gate evidence.
            </p>
          </Callout>
        )}

        <DemoSection submission={submission} demo={demo} csrf={csrf} freshDemoUrl={freshDemoUrl} />

        {manifest !== null ? <GatesSection manifest={manifest} /> : null}

        {manifest !== null ? <ApprovalSection manifest={manifest} decision={decision} /> : null}

        {canAct && manifest !== null && head !== null ? (
          <ActionsSection
            submission={submission}
            csrf={csrf}
            decision={decision}
            headDigest={head.digest}
          />
        ) : null}

        <p>
          <a class="rv-back-link" href={`/operator/factory/${submission.id}`}>
            <span aria-hidden="true">{'← '}</span>Back to submission
          </a>
        </p>
      </Page>
    </ReviewShell>
  );
};

const StatusBanner: FC<{ readonly status: string; readonly decision: MergeDecision }> = ({
  status,
  decision,
}) => {
  if (status === 'merged') return null;
  if (status === 'changes_requested') {
    return (
      <Callout tone="caution" title="Changes requested">
        <p>You asked for changes. The module returns to the factory for regeneration.</p>
      </Callout>
    );
  }
  if (status === 'approved') {
    return decision.allowed ? (
      <Callout tone="positive" title="Approved — ready to promote">
        <p>Your approval is recorded and the merge gate is satisfied.</p>
      </Callout>
    ) : (
      <Callout tone="info" title="Approved — not yet mergeable">
        <p>Your approval is recorded, but the merge gate is not yet satisfied (see below).</p>
      </Callout>
    );
  }
  return (
    <Callout tone="info" title="Awaiting your review">
      <p>Test the module via the demo link, then approve or request changes.</p>
    </Callout>
  );
};

const CapabilitySection: FC<{
  readonly manifest: FactorySodManifest;
  readonly head: FactoryModuleManifestRecord | null;
  readonly submission: FactorySubmissionRecord;
}> = ({ manifest, head, submission }) => {
  const categories =
    manifest.declaredActionCategories.length > 0
      ? manifest.declaredActionCategories.join(', ')
      : 'none';
  return (
    <Section
      id="capability"
      title="What this module claims to do"
      description="The capability declaration the generated module carries, bound to the evidence manifest."
    >
      <DataList
        entries={[
          { term: 'Module', value: manifest.moduleId, mono: true },
          { term: 'Kind', value: submission.kind },
          { term: 'Tier', value: <Badge tone="info">{manifest.moduleTier}</Badge> },
          { term: 'Declared action categories', value: categories },
          {
            term: 'Consequential',
            value: isConsequential(manifest) ? (
              <Badge tone="warning">yes — needs {requiredApproverCount(manifest)} approvers</Badge>
            ) : (
              <Badge tone="neutral">no — needs {requiredApproverCount(manifest)} approver</Badge>
            ),
          },
          { term: 'Spec digest', value: manifest.specDigest, mono: true },
          { term: 'Manifest digest', value: head?.digest ?? '—', mono: true },
          { term: 'Manifest revision', value: String(manifest.revision), mono: true },
          {
            term: 'Additive scope',
            value: submission.additiveScope ?? '—',
          },
        ]}
      />
    </Section>
  );
};

const DemoSection: FC<{
  readonly submission: FactorySubmissionRecord;
  readonly demo: FactoryDemoRecord | null;
  readonly csrf: string;
  readonly freshDemoUrl?: string | undefined;
}> = ({ submission, demo, csrf, freshDemoUrl }) => (
  <Section
    id="demo"
    title="Test it live"
    description="Open a disposable demo of the module before you accept it. The link is a one-time bearer credential — copy it now; it is shown once."
  >
    {freshDemoUrl !== undefined ? (
      <Callout tone="positive" title="Your demo link (copy it now)">
        <p class="rv-data-list__value" data-mono="true">
          <a href={freshDemoUrl}>{freshDemoUrl}</a>
        </p>
      </Callout>
    ) : null}
    {demo !== null && demo.demoTenantRef !== null && demo.status === 'active' ? (
      <form method="post" action={`/operator/factory/${submission.id}/merge/demo-link`}>
        <input type="hidden" name="csrf" value={csrf} />
        <Button type="submit" variant="secondary">
          Get a fresh demo link
        </Button>
      </form>
    ) : (
      <Callout tone="caution" title="No live demo">
        <p>There is no active demo for this submission. A demo must be provisioned first.</p>
      </Callout>
    )}
  </Section>
);

const GatesSection: FC<{ readonly manifest: FactorySodManifest }> = ({ manifest }) => (
  <Section
    id="gates"
    title="Hermetic gate outcomes"
    description="The mechanical checks recorded at verification time. All four must be green for the merge gate to allow promotion — they stand in for a second reviewer on a T0 module."
  >
    <Table
      columns={[
        { key: 'gate', label: 'Gate' },
        { key: 'status', label: 'Status' },
        { key: 'detail', label: 'Detail' },
      ]}
      rows={manifest.gates.map((g) => ({
        key: g.id,
        cells: {
          gate: GATE_LABELS[g.id] ?? g.id,
          status:
            g.status === 'passed' ? (
              <Badge tone="positive">passed</Badge>
            ) : (
              <Badge tone="danger">failed</Badge>
            ),
          detail: g.detail,
        },
      }))}
      emptyLabel="No gate evidence recorded."
    />
  </Section>
);

const ApprovalSection: FC<{
  readonly manifest: FactorySodManifest;
  readonly decision: MergeDecision;
}> = ({ manifest, decision }) => (
  <Section
    id="approval"
    title="Merge-gate decision"
    description="The live, fail-closed decision from the Segregation-of-Duties gate — the same control that runs at promotion."
  >
    <DataList
      entries={[
        { term: 'Approvers recorded', value: String(manifest.approvers.length), mono: true },
        {
          term: 'Distinct human approvers',
          value: `${decision.approverCount} / ${decision.requiredApprovers}`,
          mono: true,
        },
        {
          term: 'Gate',
          value: decision.allowed ? (
            <Badge tone="positive">would allow</Badge>
          ) : (
            <Badge tone="danger">refuses</Badge>
          ),
        },
      ]}
    />
    {!decision.allowed && decision.reasons.length > 0 ? (
      <Callout tone="danger" title="Why the gate refuses">
        <ul>
          {decision.reasons.map((r) => (
            <li key={r} class="rv-data-list__value" data-mono="true">
              {r}
            </li>
          ))}
        </ul>
      </Callout>
    ) : null}
  </Section>
);

const ActionsSection: FC<{
  readonly submission: FactorySubmissionRecord;
  readonly csrf: string;
  readonly decision: MergeDecision;
  // The head manifest digest the submitter is looking at — carried into the
  // approve POST so the approval binds to the exact artifact reviewed.
  readonly headDigest: string;
}> = ({ submission, csrf, decision, headDigest }) => {
  const base = `/operator/factory/${submission.id}/merge`;
  const showExplicitPromote =
    submission.status === 'approved' && !submission.autoMerge && decision.allowed;
  return (
    <Section
      id="actions"
      title="Your decision"
      description="Approve to record your sign-off, or request changes to send it back to the factory."
    >
      <DataList
        entries={[
          {
            term: 'Auto-merge',
            value: submission.autoMerge ? (
              <Badge tone="warning">on — approval promotes automatically</Badge>
            ) : (
              <Badge tone="neutral">off — promotion needs an explicit step</Badge>
            ),
          },
        ]}
      />

      <form method="post" action={`${base}/auto-merge`}>
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="enabled" value={submission.autoMerge ? 'false' : 'true'} />
        <Button type="submit" variant="secondary">
          {submission.autoMerge ? 'Turn auto-merge off' : 'Turn auto-merge on'}
        </Button>
      </form>

      <form method="post" action={`${base}/approve`}>
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="reviewed_digest" value={headDigest} />
        <Button type="submit" variant="primary">
          Approve
        </Button>
      </form>

      {showExplicitPromote ? (
        <form method="post" action={`${base}/promote`}>
          <input type="hidden" name="csrf" value={csrf} />
          <Button type="submit" variant="primary">
            Promote (enter CI/CD)
          </Button>
        </form>
      ) : null}

      <form method="post" action={`${base}/request-changes`}>
        <input type="hidden" name="csrf" value={csrf} />
        <Textarea
          id="feedback"
          name="feedback"
          label="Request changes"
          placeholder="Describe what needs to change before this can be accepted."
          rows={4}
        />
        <Button type="submit" variant="danger">
          Request changes
        </Button>
      </form>
    </Section>
  );
};
