// Operator review-queue UI. Server-rendered Hono JSX with Tailwind CDN
// styling and HTMX for partial swaps — the operator approves, edits, or
// rejects a pending action and only that card re-renders.
//
// Phase 1 v0: every action arrives with disposition='pending'. The
// review queue is the only UI surface that moves an action to
// approved | edited | rejected. Sprint 5 part 5d adds the outbound
// shipper that picks up approved/edited actions and hands them to the
// right adapter.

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
      <ActionCard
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
    return c.html(<EditFormCard action={action} />);
  });

  // HTMX: approve. Returns the resolved-state card to swap in.
  // For action types that activate downstream state (currently:
  // propose_pricing_model → pricing_models table), the post-decision
  // hook fires here. The hook is idempotent — safe to invoke even if
  // the action is not one of those types.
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
      return c.html(<ResolvedCard action={updated} />);
    } catch (err) {
      return c.html(<ErrorFragment message={errorMessage(err)} />, 409);
    }
  });

  // HTMX: reject. Returns the resolved-state card.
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
      return c.html(<ResolvedCard action={updated} />);
    } catch (err) {
      return c.html(<ErrorFragment message={errorMessage(err)} />, 409);
    }
  });

  // HTMX: edit. Form-encoded body fields land here; we package them as
  // payload_final and ship as 'edited'.
  //
  // Two payload shapes are supported. Most action types (send_email_reply
  // and friends) have a flat shape — the form fields map 1:1 to payload
  // keys. For nested shapes (notably propose_pricing_model with an
  // `entries` array), the form may submit a single `_payload_json` field
  // carrying the entire structured payload as a JSON string; if present,
  // it replaces the field-by-field reconstruction. v0 limit: we don't
  // yet ship a structured editor for nested payloads — design-partner
  // operators paste JSON. A bespoke editor is a later UI sprint.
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
      return c.html(<ResolvedCard action={updated} />);
    } catch (err) {
      return c.html(<ErrorFragment message={errorMessage(err)} />, 409);
    }
  });

  return app;
}

export const ReviewQueuePage: FC<{
  actions: readonly Action[];
  operatorName: string;
  operatorRole: OperatorRole;
  viewerOperatorId: OperatorId;
}> = ({ actions, operatorName, operatorRole, viewerOperatorId }) => (
  <Shell
    title="Review queue · Reeve"
    htmx="2.0.3"
    bodyClass="bg-stone-50 text-stone-900 antialiased"
  >
    <main class="mx-auto max-w-3xl px-4 py-8">
      <header class="flex items-baseline justify-between">
        <h1 class="text-2xl font-semibold">Review queue</h1>
        <span class="text-sm text-stone-500">
          Signed in as {operatorName} · {operatorRole.replace('_', ' ')}
        </span>
      </header>
      <p class="mt-1 text-sm text-stone-600">
        {actions.length === 0
          ? 'Nothing pending in your queue.'
          : `${actions.length} pending action${actions.length === 1 ? '' : 's'}.`}
      </p>
      <ul class="mt-6 flex flex-col gap-3" id="queue-list">
        {actions.map((a) => (
          <li key={a.id} id={cardId(a.id)}>
            <ActionCard action={a} role={operatorRole} viewerOperatorId={viewerOperatorId} />
          </li>
        ))}
      </ul>
    </main>
  </Shell>
);

const ActionCard: FC<{
  action: Action;
  role: OperatorRole;
  viewerOperatorId: OperatorId;
  expanded?: boolean;
}> = ({ action, role, viewerOperatorId, expanded }) => {
  const accent = reviewClassAccent(action.reviewClass);
  const decidable = canDecide(action, role, viewerOperatorId);
  return (
    <article
      id={cardId(action.id)}
      class={`rounded-lg border ${accent.border} ${accent.bg} p-4 shadow-sm`}
    >
      <header class="flex items-baseline justify-between">
        <div>
          <span class="text-xs uppercase tracking-wide text-stone-500">
            {action.proposedBy} · {action.actionType}
          </span>
          <h2 class="mt-1 text-base font-semibold text-stone-900">{previewSubject(action)}</h2>
        </div>
        <span
          class={`rounded-full px-2 py-0.5 text-xs font-medium ${accent.badgeBg} ${accent.badgeText}`}
        >
          {action.reviewClass}
        </span>
      </header>

      <ProposalBody action={action} expanded={expanded ?? false} />

      <Rationale action={action} />

      {decidable ? (
        <footer class="mt-4 flex items-center gap-2">
          <button
            type="button"
            class="rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700"
            hx-post={`/operator/actions/${action.id}/approve`}
            hx-target={`#${cardId(action.id)}`}
            hx-swap="outerHTML"
          >
            Approve as-is
          </button>
          <button
            type="button"
            class="rounded-md bg-stone-200 px-3 py-1.5 text-sm font-medium text-stone-900 hover:bg-stone-300"
            hx-get={`/operator/actions/${action.id}/edit-form`}
            hx-target={`#${cardId(action.id)}`}
            hx-swap="outerHTML"
          >
            Edit
          </button>
          <button
            type="button"
            class="ml-auto rounded-md border border-stone-300 px-3 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-100"
            hx-post={`/operator/actions/${action.id}/reject`}
            hx-target={`#${cardId(action.id)}`}
            hx-swap="outerHTML"
            hx-confirm="Reject this draft? The customer won't receive a reply through reeve."
          >
            Reject
          </button>
        </footer>
      ) : (
        <footer class="mt-4 text-xs italic text-stone-500">
          View-only — your role can see this but cannot decide on it.
        </footer>
      )}
    </article>
  );
};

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

// Edit form is requested via HTMX; replaces the card body with an inline
// form. Submit posts to /edit, which swaps the resolved card back in.
export const EditFormCard: FC<{ action: Action }> = ({ action }) => {
  const payload = action.payload as { to?: string; subject?: string; body?: string };
  return (
    <article
      id={cardId(action.id)}
      class="rounded-lg border border-amber-200 bg-amber-50 p-4 shadow-sm"
    >
      <header class="flex items-baseline justify-between">
        <span class="text-xs uppercase tracking-wide text-stone-500">
          Editing {action.actionType}
        </span>
        <span class="text-xs text-stone-500">{action.reviewClass}</span>
      </header>
      <form
        class="mt-3 flex flex-col gap-2"
        hx-post={`/operator/actions/${action.id}/edit`}
        hx-target={`#${cardId(action.id)}`}
        hx-swap="outerHTML"
      >
        <label class="flex flex-col gap-1 text-sm">
          <span class="text-stone-600">To</span>
          <input
            class="rounded border border-stone-300 px-2 py-1 text-sm"
            type="text"
            name="to"
            value={payload.to ?? ''}
          />
        </label>
        <label class="flex flex-col gap-1 text-sm">
          <span class="text-stone-600">Subject</span>
          <input
            class="rounded border border-stone-300 px-2 py-1 text-sm"
            type="text"
            name="subject"
            value={payload.subject ?? ''}
          />
        </label>
        <label class="flex flex-col gap-1 text-sm">
          <span class="text-stone-600">Body</span>
          {/* Inline children — JSX-on-newline inside a textarea preserves
              the indentation as part of the rendered value. */}
          <textarea
            class="min-h-[8rem] rounded border border-stone-300 px-2 py-1 text-sm"
            name="body"
          >
            {payload.body ?? ''}
          </textarea>
        </label>
        <div class="mt-2 flex items-center gap-2">
          <button
            type="submit"
            class="rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700"
          >
            Approve edited
          </button>
          <button
            type="button"
            class="rounded-md border border-stone-300 px-3 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-100"
            hx-get={`/operator/actions/${action.id}`}
            hx-target={`#${cardId(action.id)}`}
            hx-swap="outerHTML"
          >
            Cancel
          </button>
        </div>
      </form>
    </article>
  );
};

const ResolvedCard: FC<{ action: Action }> = ({ action }) => {
  const tone =
    action.disposition === 'rejected'
      ? 'border-stone-300 bg-stone-100 text-stone-600'
      : 'border-emerald-200 bg-emerald-50 text-emerald-900';
  return (
    <article id={cardId(action.id)} class={`rounded-lg border ${tone} p-3 text-sm`}>
      <span class="font-medium">{action.disposition}</span>
      {action.payloadFinal ? <span class="ml-1 text-stone-600">(edited)</span> : null}
      <span class="ml-2 text-stone-500">— {action.actionType}</span>
    </article>
  );
};

const NotFoundFragment: FC = () => (
  <div class="rounded-md border border-stone-300 bg-white p-3 text-sm text-stone-600">
    Not found.
  </div>
);

const ErrorFragment: FC<{ message: string }> = ({ message }) => (
  <div class="rounded-md border border-rose-300 bg-rose-50 p-3 text-sm text-rose-800">
    {message}
  </div>
);

const ProposalBody: FC<{ action: Action; expanded: boolean }> = ({ action, expanded }) => {
  const payload = action.payload as { to?: string; subject?: string; body?: string };
  return (
    <div class="mt-3 rounded-md border border-stone-200 bg-white p-3 text-sm">
      {payload.to ? (
        <p class="text-xs text-stone-500">
          To <span class="font-mono text-stone-700">{payload.to}</span>
        </p>
      ) : null}
      {payload.subject ? <p class="mt-0.5 text-stone-900 font-medium">{payload.subject}</p> : null}
      <pre class="mt-2 whitespace-pre-wrap font-sans text-stone-800">
        {expanded ? (payload.body ?? '') : truncate(payload.body ?? '', 320)}
      </pre>
    </div>
  );
};

const Rationale: FC<{ action: Action }> = ({ action }) => {
  const r = action.rationale as Record<string, unknown>;
  const reasoning = typeof r.agent_reasoning === 'string' ? r.agent_reasoning : null;
  const decisionReason = typeof r.hypervisor_reason === 'string' ? r.hypervisor_reason : null;
  if (!reasoning && !decisionReason) return null;
  return (
    <details class="mt-3 text-xs text-stone-600">
      <summary class="cursor-pointer text-stone-500 hover:text-stone-700">Why this draft</summary>
      <div class="mt-2 space-y-1">
        {reasoning ? (
          <p>
            <span class="font-medium text-stone-700">Agent:</span> {reasoning}
          </p>
        ) : null}
        {decisionReason ? (
          <p>
            <span class="font-medium text-stone-700">Hypervisor:</span> {decisionReason}
          </p>
        ) : null}
      </div>
    </details>
  );
};

function reviewClassAccent(rc: Action['reviewClass']): {
  border: string;
  bg: string;
  badgeBg: string;
  badgeText: string;
} {
  switch (rc) {
    case 'routine':
      return {
        border: 'border-stone-200',
        bg: 'bg-white',
        badgeBg: 'bg-stone-100',
        badgeText: 'text-stone-700',
      };
    case 'standard':
      return {
        border: 'border-sky-200',
        bg: 'bg-white',
        badgeBg: 'bg-sky-100',
        badgeText: 'text-sky-800',
      };
    case 'sensitive':
      return {
        border: 'border-amber-200',
        bg: 'bg-amber-50',
        badgeBg: 'bg-amber-100',
        badgeText: 'text-amber-900',
      };
    case 'restricted':
      return {
        border: 'border-rose-300',
        bg: 'bg-rose-50',
        badgeBg: 'bg-rose-100',
        badgeText: 'text-rose-900',
      };
  }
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
