// Operator review-queue UI. Server-rendered Hono JSX composed entirely from the
// .rv-* Dispatch component library (design-system plan 05, Phase-1 Slice 2) —
// ZERO Tailwind utilities, no raw hex, no inline style. Each pending action is
// the SIGNATURE ActionCard; the operator approves or rejects a draft.
//
// NO JAVASCRIPT IS REQUIRED. The decision controls are real
// `<form method="post" action="/operator/actions/:id/{approve,reject}">` posts:
// with JS off the form submits natively and the route 303-redirects back to the
// queue (Post/Redirect/Get). HTMX is progressive enhancement only — the same
// forms also carry hx-post/hx-target so a JS client swaps just the one card, and
// the route returns the swapped-in fragment when the `HX-Request` header is set.
//
// Phase 1 v0: every action arrives with disposition='pending'. The review queue
// is the only UI surface that moves an action to approved | edited | rejected.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { emitDecisionFeedback } from '../../apprentice/index.js';
import {
  actionCategoryFor,
  canDecideOnAction,
  canViewActionForRole,
} from '../../domain/operator-authority.js';
import type { OperatorId, OperatorRole } from '../../domain/types.js';
import {
  type Action,
  type ActionId,
  decideAction,
  getActionById,
  listPendingActionsForRole,
  actionId as toActionId,
} from '../../persistence/actions.js';
import { activatePricingModelFromAction } from '../../persistence/pricing-models.js';
import { actionTypeAppliesForTenant } from '../../plugins/tenant-scope.js';
import { requireAuth } from '../auth/middleware.js';
import {
  ActionCard,
  Badge,
  Button,
  Callout,
  type DataListEntry,
  EmptyState,
  FormField,
  Page,
  PageHeader,
  Textarea,
} from '../design/components/index.js';
import { Shell } from '../design/shell.js';

export function reviewQueueRoutes(): Hono {
  const app = new Hono();

  app.get('/operator/review-queue', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const pending = await listPendingActionsForRole(
      auth.tenantId,
      auth.operator.role,
      auth.operator.id,
    );
    return c.html(
      <ReviewQueuePage
        actions={pending}
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        viewerOperatorId={auth.operator.id}
      />,
    );
  });

  app.get('/operator/actions/:id', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const id = toActionId(c.req.param('id'));
    const action = await getActionById(auth.tenantId, id);
    if (!action) return c.html(<NotFoundFragment />, 404);
    // GAP-7: a plugin/factory-module action is invisible to a tenant that has
    // not enabled the module — treat as not-found (don't reveal it exists).
    // Same tenant-scope decision as the list filter, so the surfaces agree.
    if (!(await actionTypeAppliesForTenant(auth.tenantId, action.actionType))) {
      return c.html(<NotFoundFragment />, 404);
    }
    if (!isVisibleToRole(action, auth.operator.role, auth.operator.id)) {
      return c.html(<NotFoundFragment />, 404);
    }
    return c.html(
      <PendingActionCard
        action={action}
        role={auth.operator.role}
        viewerOperatorId={auth.operator.id}
        expanded
      />,
    );
  });

  app.get('/operator/actions/:id/edit-form', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const id = toActionId(c.req.param('id'));
    const action = await getActionById(auth.tenantId, id);
    if (!action) return c.html(<NotFoundFragment />, 404);
    // GAP-7: not-found for an action whose module this tenant has not enabled.
    if (!(await actionTypeAppliesForTenant(auth.tenantId, action.actionType))) {
      return c.html(<NotFoundFragment />, 404);
    }
    if (!canDecide(action, auth.operator.role, auth.operator.id)) {
      return c.html(<ErrorFragment message="Your role cannot edit this action." />, 403);
    }
    // JS-optional: htmx swaps the card body for the inline edit form; a no-JS
    // client (the "Edit draft" link is a real <a href>) gets a FULL editable page.
    if (isHtmx(c)) return c.html(<EditFormCard action={action} />);
    return c.html(
      <EditFormPage
        action={action}
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
      />,
    );
  });

  // Approve. Progressive enhancement + no-JS both supported:
  //   - HX-Request present (htmx) → return the resolved-state card fragment to
  //     swap in place (behavior as before).
  //   - HX-Request absent (JS off, native <form> submit) → same mutation, then
  //     303-redirect back to the queue (Post/Redirect/Get).
  // For action types that activate downstream state (currently:
  // propose_pricing_model → pricing_models table), the post-decision hook fires
  // here. The hook is idempotent — safe even when the action is not one of those.
  app.post('/operator/actions/:id/approve', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const id = toActionId(c.req.param('id'));
    const existing = await getActionById(auth.tenantId, id);
    if (!existing) return c.html(<NotFoundFragment />, 404);
    // GAP-7: not-found for an action whose module this tenant has not enabled.
    if (!(await actionTypeAppliesForTenant(auth.tenantId, existing.actionType))) {
      return c.html(<NotFoundFragment />, 404);
    }
    if (!canDecide(existing, auth.operator.role, auth.operator.id)) {
      return c.html(<ErrorFragment message="Your role cannot approve this action." />, 403);
    }
    try {
      const updated = await decideAction(auth.tenantId, id, {
        disposition: 'approved',
        operatorId: auth.operator.id,
      });
      await activatePricingModelFromAction(auth.tenantId, updated.id);
      void emitDecisionFeedback({ tenantId: auth.tenantId, action: updated });
      if (isHtmx(c)) return c.html(<ResolvedCard action={updated} />);
      return c.redirect('/operator/review-queue', 303);
    } catch (err) {
      return c.html(<ErrorFragment message={errorMessage(err)} />, 409);
    }
  });

  // Reject. Same HX-Request branch + no-JS 303-redirect as approve.
  app.post('/operator/actions/:id/reject', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const id = toActionId(c.req.param('id'));
    const existing = await getActionById(auth.tenantId, id);
    if (!existing) return c.html(<NotFoundFragment />, 404);
    // GAP-7: not-found for an action whose module this tenant has not enabled.
    if (!(await actionTypeAppliesForTenant(auth.tenantId, existing.actionType))) {
      return c.html(<NotFoundFragment />, 404);
    }
    if (!canDecide(existing, auth.operator.role, auth.operator.id)) {
      return c.html(<ErrorFragment message="Your role cannot reject this action." />, 403);
    }
    try {
      const updated = await decideAction(auth.tenantId, id, {
        disposition: 'rejected',
        operatorId: auth.operator.id,
      });
      void emitDecisionFeedback({ tenantId: auth.tenantId, action: updated });
      if (isHtmx(c)) return c.html(<ResolvedCard action={updated} />);
      return c.redirect('/operator/review-queue', 303);
    } catch (err) {
      return c.html(<ErrorFragment message={errorMessage(err)} />, 409);
    }
  });

  // Edit. Form-encoded body fields land here; we package them as payload_final
  // and ship as 'edited'. Same HX-Request branch + no-JS 303-redirect on success.
  //
  // Two payload shapes are supported. Most action types (send_email_reply and
  // friends) have a flat shape — the form fields map 1:1 to payload keys. For
  // nested shapes (notably propose_pricing_model with an `entries` array), the
  // form may submit a single `_payload_json` field carrying the entire
  // structured payload as a JSON string; if present, it replaces the
  // field-by-field reconstruction. v0 limit: no structured editor for nested
  // payloads yet — design-partner operators paste JSON.
  app.post('/operator/actions/:id/edit', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const id = toActionId(c.req.param('id'));
    const existing = await getActionById(auth.tenantId, id);
    if (!existing) return c.html(<NotFoundFragment />, 404);
    // GAP-7: not-found for an action whose module this tenant has not enabled.
    if (!(await actionTypeAppliesForTenant(auth.tenantId, existing.actionType))) {
      return c.html(<NotFoundFragment />, 404);
    }
    if (!canDecide(existing, auth.operator.role, auth.operator.id)) {
      return c.html(<ErrorFragment message="Your role cannot edit this action." />, 403);
    }
    const form = await c.req.formData();
    let payloadFinal: Record<string, unknown> = {};
    const jsonPayload = form.get('_payload_json');
    if (typeof jsonPayload === 'string' && jsonPayload.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(jsonPayload);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payloadFinal = parsed as Record<string, unknown>;
        } else {
          return c.html(<ErrorFragment message="_payload_json must be a JSON object" />, 400);
        }
      } catch (err) {
        return c.html(
          <ErrorFragment message={`invalid JSON in _payload_json: ${errorMessage(err)}`} />,
          400,
        );
      }
    } else {
      form.forEach((value, key) => {
        if (typeof value === 'string') payloadFinal[key] = value;
      });
    }
    try {
      const updated = await decideAction(auth.tenantId, id, {
        disposition: 'edited',
        operatorId: auth.operator.id,
        payloadFinal,
      });
      await activatePricingModelFromAction(auth.tenantId, updated.id);
      void emitDecisionFeedback({ tenantId: auth.tenantId, action: updated });
      if (isHtmx(c)) return c.html(<ResolvedCard action={updated} />);
      return c.redirect('/operator/review-queue', 303);
    } catch (err) {
      return c.html(<ErrorFragment message={errorMessage(err)} />, 409);
    }
  });

  return app;
}

/** True when the request is an htmx AJAX request (progressive enhancement). */
function isHtmx(c: { req: { header(name: string): string | undefined } }): boolean {
  return c.req.header('HX-Request') !== undefined;
}

export const ReviewQueuePage: FC<{
  actions: readonly Action[];
  operatorName: string;
  operatorRole: OperatorRole;
  viewerOperatorId: OperatorId;
}> = ({ actions, operatorName, operatorRole, viewerOperatorId }) => (
  <Shell title="Review queue · Reeve" htmx="2.0.3">
    <PageHeader
      brand="Reeve"
      title="Review queue"
      context={`Signed in as ${operatorName}`}
      role={formatRole(operatorRole)}
    />
    <Page>
      {actions.length === 0 ? (
        <EmptyState
          title="Nothing pending in your queue."
          description="When Reeve drafts an action that needs your call, it appears here to approve or reject. The review queue is the only place an action moves out of pending."
        />
      ) : (
        <p>{`${actions.length} pending action${actions.length === 1 ? '' : 's'} awaiting your review.`}</p>
      )}
      <ul id="queue-list">
        {actions.map((a) => (
          <li key={a.id}>
            <PendingActionCard action={a} role={operatorRole} viewerOperatorId={viewerOperatorId} />
          </li>
        ))}
      </ul>
    </Page>
  </Shell>
);

// A pending action rendered as the signature ActionCard: a teal "proposed"
// status-edge, scannable mono facts (To, review class, the agent/hypervisor
// rationale), the draft body as the summary, and approve/reject as real no-JS
// forms that htmx also enhances (hx-post + hx-target to swap this one card).
const PendingActionCard: FC<{
  action: Action;
  role: OperatorRole;
  viewerOperatorId: OperatorId;
  expanded?: boolean;
}> = ({ action, role, viewerOperatorId, expanded }) => {
  const anchor = cardId(action.id);
  const summary = proposalSummary(action, expanded ?? false);
  return (
    <ActionCard
      id={anchor}
      actionType={action.actionType}
      proposedBy={action.proposedBy}
      subject={previewSubject(action)}
      status="proposed"
      facts={actionFacts(action)}
      approveAction={`/operator/actions/${action.id}/approve`}
      declineAction={`/operator/actions/${action.id}/reject`}
      declineLabel="Reject"
      decidable={canDecide(action, role, viewerOperatorId)}
      hxTarget={`#${anchor}`}
      declineConfirm="Reject this draft? The customer won't receive a reply through reeve."
      editAction={`/operator/actions/${action.id}/edit-form`}
      {...(summary !== undefined ? { summary } : {})}
    />
  );
};

/** The scannable key facts for an action, in the mono "precise record" face. */
function actionFacts(action: Action): DataListEntry[] {
  const payload = action.payload as { to?: string };
  const facts: DataListEntry[] = [];
  if (typeof payload.to === 'string' && payload.to.length > 0) {
    facts.push({ term: 'To', value: payload.to, mono: true });
  }
  facts.push({ term: 'Review class', value: action.reviewClass, mono: true });
  const rationale = action.rationale as Record<string, unknown>;
  if (typeof rationale.agent_reasoning === 'string' && rationale.agent_reasoning.length > 0) {
    facts.push({ term: 'Agent reasoning', value: rationale.agent_reasoning });
  }
  if (typeof rationale.hypervisor_reason === 'string' && rationale.hypervisor_reason.length > 0) {
    facts.push({ term: 'Hypervisor', value: rationale.hypervisor_reason });
  }
  return facts;
}

/** The draft body as the card summary (truncated in the list, full when expanded). */
function proposalSummary(action: Action, expanded: boolean): string | undefined {
  const payload = action.payload as { body?: string };
  const body = payload.body ?? '';
  if (body.length === 0) return undefined;
  return expanded ? body : truncate(body, 320);
}

function isVisibleToRole(
  action: Action,
  role: OperatorRole,
  viewerOperatorId: OperatorId,
): boolean {
  if (!canViewActionForRole(role, action.actionType, action.payload)) return false;
  return withinAssignmentScope(action, role, viewerOperatorId);
}

function canDecide(action: Action, role: OperatorRole, viewerOperatorId: OperatorId): boolean {
  if (!canDecideOnAction(role, action.actionType, action.payload)) return false;
  return withinAssignmentScope(action, role, viewerOperatorId);
}

// The list route (listPendingActionsForRole, persistence/actions.ts) narrows
// by per-operator assignment on top of category authority: an apprentice sees
// only actions assigned to them; a journeyman sees work-category actions
// assigned to them OR unassigned; owner/read_only/bookkeeper are unfiltered by
// assignment. The item-level endpoints (GET :id, edit-form, approve, reject,
// edit) must apply the SAME narrowing — otherwise an apprentice could view or
// decide on an action assigned to a different operator by hitting its id
// directly, escaping their queue scope. This mirrors that filter exactly.
function withinAssignmentScope(
  action: Action,
  role: OperatorRole,
  viewerOperatorId: OperatorId,
): boolean {
  if (role === 'apprentice') return action.assignedOperatorId === viewerOperatorId;
  if (role === 'journeyman') {
    if (actionCategoryFor(action.actionType) !== 'work') return true;
    return action.assignedOperatorId === null || action.assignedOperatorId === viewerOperatorId;
  }
  return true;
}

// The no-JS full page for editing a draft: the same EditFormCard, wrapped in the
// Shell + Dispatch chrome. A JS-off operator reaches this by following the real
// "Edit draft" <a href> on the ActionCard; the form inside posts to /edit which
// 303-redirects back to the queue. Zero utilities.
const EditFormPage: FC<{
  action: Action;
  operatorName: string;
  operatorRole: OperatorRole;
}> = ({ action, operatorName, operatorRole }) => (
  <Shell title="Edit draft · Reeve" htmx="2.0.3">
    <PageHeader
      brand="Reeve"
      title="Edit draft"
      context={`Signed in as ${operatorName}`}
      role={formatRole(operatorRole)}
    />
    <Page>
      <EditFormCard action={action} />
    </Page>
  </Shell>
);

// Edit form: htmx swaps the card body for this inline form; a no-JS client gets
// it inside a full page (EditFormPage). Submit posts to /edit (fragment for
// htmx, 303-to-queue for no-JS). Cancel is a real <a> back to the queue (no-JS)
// that htmx enhances to restore the single card in place. It composes the
// FormField + Textarea + Button primitives; the anchor id is preserved so the
// swap targets the same card. No utilities, no raw hex, no inline style.
export const EditFormCard: FC<{ action: Action }> = ({ action }) => {
  const payload = action.payload as { to?: string; subject?: string; body?: string };
  const anchor = cardId(action.id);
  return (
    <article id={anchor} class="rv-action-card" data-status="held">
      <header class="rv-action-card__header">
        <div class="rv-action-card__heading">
          <p class="rv-action-card__kicker">Editing · {action.actionType}</p>
          <h2 class="rv-action-card__title">{previewSubject(action)}</h2>
        </div>
        <Badge tone="warning">{action.reviewClass}</Badge>
      </header>
      <form
        method="post"
        action={`/operator/actions/${action.id}/edit`}
        hx-post={`/operator/actions/${action.id}/edit`}
        hx-target={`#${anchor}`}
        hx-swap="outerHTML"
      >
        <FormField id={`edit-to-${action.id}`} name="to" label="To" value={payload.to ?? ''} />
        <FormField
          id={`edit-subject-${action.id}`}
          name="subject"
          label="Subject"
          value={payload.subject ?? ''}
        />
        <Textarea
          id={`edit-body-${action.id}`}
          name="body"
          label="Body"
          value={payload.body ?? ''}
          rows={8}
        />
        <div class="rv-action-card__actions">
          <Button variant="primary" type="submit">
            Approve edited
          </Button>
          {/* Cancel: a real link back to the queue (works with JS off); htmx
              enhances it to restore just this card in place, no change made. */}
          <a
            class="rv-button"
            data-variant="secondary"
            href="/operator/review-queue"
            hx-get={`/operator/actions/${action.id}`}
            hx-target={`#${anchor}`}
            hx-swap="outerHTML"
          >
            Cancel
          </a>
        </div>
      </form>
    </article>
  );
};

// The post-decision fragment (htmx swap): the same anchor id, a Callout stating
// the outcome. No-JS never reaches this — it 303-redirects to the re-rendered
// queue instead, where the decided action has left the pending list.
const ResolvedCard: FC<{ action: Action }> = ({ action }) => (
  <article id={cardId(action.id)}>
    <Callout tone={action.disposition === 'rejected' ? 'info' : 'positive'}>
      {`${action.disposition} — ${action.actionType}`}
    </Callout>
  </article>
);

const NotFoundFragment: FC = () => <Callout tone="danger" title="Not found." />;

const ErrorFragment: FC<{ message: string }> = ({ message }) => (
  <Callout tone="danger">{message}</Callout>
);

/** `read_only` → `Read Only`; the header's role chip label. */
function formatRole(role: OperatorRole): string {
  return role
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function previewSubject(action: Action): string {
  const p = action.payload as { subject?: string; reason?: string };
  return p.subject ?? p.reason ?? action.actionType;
}

function truncate(text: string, n: number): string {
  if (text.length <= n) return text;
  return `${text.slice(0, n).trimEnd()}…`;
}

function cardId(id: ActionId): string {
  return `action-${id}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Unknown error';
}
