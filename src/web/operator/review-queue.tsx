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
import type { Child, FC } from 'hono/jsx';
import { emitDecisionFeedback } from '../../apprentice/index.js';
import {
  actionCategoryFor,
  canDecideOnAction,
  canViewActionForRole,
} from '../../domain/operator-authority.js';
import type { ReviewClass } from '../../domain/review-class.js';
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
import { getTenantById } from '../../persistence/tenants.js';
import { actionTypeAppliesForTenant } from '../../plugins/tenant-scope.js';
import { requireAuth } from '../auth/middleware.js';
import {
  BackLink,
  Badge,
  type BadgeTone,
  Button,
  Callout,
  DataList,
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
    const [pending, tenant] = await Promise.all([
      listPendingActionsForRole(auth.tenantId, auth.operator.role, auth.operator.id),
      getTenantById(auth.tenantId),
    ]);
    return c.html(
      <ReviewQueuePage
        actions={pending}
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        viewerOperatorId={auth.operator.id}
        businessName={tenant?.name ?? 'Your business'}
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
    const tenant = await getTenantById(auth.tenantId);
    return c.html(
      <PendingActionCard
        action={action}
        role={auth.operator.role}
        viewerOperatorId={auth.operator.id}
        businessName={tenant?.name ?? 'Your business'}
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
  /** The tenant's business name — the "From" on an email proposal. */
  businessName: string;
}> = ({ actions, operatorName, operatorRole, viewerOperatorId, businessName }) => (
  <Shell title="Review queue · Reeve" htmx="2.0.3">
    <PageHeader
      brand="Reeve"
      title="Review queue"
      context={`Signed in as ${operatorName}`}
      role={formatRole(operatorRole)}
      nav={<BackLink href="/operator/dashboard" label="Dashboard" />}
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
            <PendingActionCard
              action={a}
              role={operatorRole}
              viewerOperatorId={viewerOperatorId}
              businessName={businessName}
            />
          </li>
        ))}
      </ul>
    </Page>
  </Shell>
);

// A pending action rendered in its NATIVE form so the operator sees EXACTLY what
// reeve will do: an email proposal shows From/To/Subject/Body; an SMS shows
// To/Message; a human-review flag shows the reason and the ask (never blank
// email fields); a pricing proposal shows its entries. The teal "proposed"
// status-edge + the review-class chip carry state; approve/reject/edit are real
// no-JS forms that htmx also enhances (hx-post + hx-target swap this one card).
const PendingActionCard: FC<{
  action: Action;
  role: OperatorRole;
  viewerOperatorId: OperatorId;
  businessName: string;
}> = ({ action, role, viewerOperatorId, businessName }) => {
  const anchor = cardId(action.id);
  const kind = previewKind(action.actionType);
  const decidable = canDecide(action, role, viewerOperatorId);
  const agentReasoning = readStr((action.rationale as Record<string, unknown>).agent_reasoning);
  return (
    <article id={anchor} class="rv-action-card" data-status="proposed">
      <header class="rv-action-card__header">
        <div class="rv-action-card__heading">
          <p class="rv-action-card__kicker">{humanType(action.actionType)} · Proposed</p>
          <h2 class="rv-action-card__title">{cardTitle(action, kind)}</h2>
        </div>
        <Badge tone={reviewTone(action.reviewClass)}>{action.reviewClass}</Badge>
      </header>
      <ActionNativeView action={action} kind={kind} businessName={businessName} />
      {agentReasoning !== undefined ? (
        <p class="rv-action-card__note">Why reeve drafted this: {agentReasoning}</p>
      ) : null}
      {decidable ? (
        <DecisionFooter
          action={action}
          anchor={anchor}
          showEdit={kind !== 'flag' && kind !== 'booking'}
        />
      ) : (
        <p class="rv-action-card__note">
          View only — your role can see this but can't decide on it.
        </p>
      )}
    </article>
  );
};

// The proposal rendered AS THE THING IT IS. Each branch reads ONLY the payload
// keys the emitting agent actually writes (see src/agents/receptionist.ts,
// src/agents/pricing-bootstrap.ts).
type PreviewKind = 'email' | 'sms' | 'flag' | 'pricing' | 'booking' | 'generic';

function previewKind(actionType: string): PreviewKind {
  switch (actionType) {
    case 'send_email_reply':
    case 'send_appointment_confirmation':
    case 'send_faq_reply':
      return 'email';
    case 'send_sms_reply':
      return 'sms';
    case 'flag_for_human_review':
      return 'flag';
    case 'propose_pricing_model':
      return 'pricing';
    case 'request_appointment':
      return 'booking';
    default:
      return 'generic';
  }
}

const ActionNativeView: FC<{ action: Action; kind: PreviewKind; businessName: string }> = ({
  action,
  kind,
  businessName,
}) => {
  switch (kind) {
    case 'email':
      return <EmailPreview action={action} businessName={businessName} />;
    case 'sms':
      return <SmsPreview action={action} />;
    case 'flag':
      return <FlagPreview action={action} />;
    case 'pricing':
      return <PricingPreview action={action} />;
    case 'booking':
      return <BookingPreview action={action} />;
    default:
      return <GenericPreview action={action} />;
  }
};

// send_email_reply / send_appointment_confirmation / send_faq_reply — receptionist
// payload { to, subject, body } (the server derives `to` from the verified
// sender). The full body is shown, never truncated — it's what gets sent.
const EmailPreview: FC<{ action: Action; businessName: string }> = ({ action, businessName }) => {
  const p = action.payload as Record<string, unknown>;
  const to = readStr(p.to) ?? '(no recipient)';
  const subject = readStr(p.subject) ?? '(no subject)';
  const body = readStr(p.body) ?? '';
  const attachments: readonly unknown[] = Array.isArray(p.attachments) ? p.attachments : [];
  const facts: DataListEntry[] = [
    { term: 'From', value: businessName },
    { term: 'To', value: recipientValue(action, to), mono: true },
    { term: 'Subject', value: subject },
  ];
  if (attachments.length > 0) {
    facts.push({ term: 'Attachments', value: attachments.map(attachmentLabel).join(', ') });
  }
  facts.push({ term: 'Body', value: <p class="rv-action-card__summary">{body}</p> });
  return <DataList entries={facts} />;
};

// send_sms_reply — receptionist payload { to, body }. No subject; texts have none.
const SmsPreview: FC<{ action: Action }> = ({ action }) => {
  const p = action.payload as Record<string, unknown>;
  const to = readStr(p.to) ?? '(no recipient)';
  const body = readStr(p.body) ?? '';
  return (
    <DataList
      entries={[
        { term: 'To', value: recipientValue(action, to), mono: true },
        { term: 'Message', value: <p class="rv-action-card__summary">{body}</p> },
      ]}
    />
  );
};

// flag_for_human_review — payload { reason, ... }. NOT an email: show what is
// being flagged and WHY, plus what the operator is asked to do. Never blank
// To/Subject/Body.
const FlagPreview: FC<{ action: Action }> = ({ action }) => {
  const p = action.payload as Record<string, unknown>;
  const reason = readStr(p.reason) ?? 'No reason was given.';
  return (
    <>
      {action.customerId !== null ? (
        <DataList
          entries={[{ term: 'Customer', value: recipientValue(action, 'View customer history') }]}
        />
      ) : null}
      <Callout tone="caution" title="Reeve couldn't handle this one — over to you.">
        <p>{reason}</p>
        <p>
          Reply to the customer directly, then approve to clear it from your queue or reject to
          dismiss it.
        </p>
      </Callout>
    </>
  );
};

// propose_pricing_model — PricingProposal payload { currency, entries[], notes }.
const PricingPreview: FC<{ action: Action }> = ({ action }) => {
  const p = action.payload as Record<string, unknown>;
  const currency = readStr(p.currency) ?? 'USD';
  const entries: readonly unknown[] = Array.isArray(p.entries) ? p.entries : [];
  const notes = readStr(p.notes);
  const facts: DataListEntry[] = [
    { term: 'Currency', value: currency, mono: true },
    { term: 'Services', value: String(entries.length), mono: true },
  ];
  if (notes !== undefined) facts.push({ term: 'Notes', value: notes });
  return (
    <>
      <DataList entries={facts} />
      {entries.length > 0 ? (
        <ul>
          {entries.map((entry) => {
            const line = pricingEntryLine(entry, currency);
            return <li key={line}>{line}</li>;
          })}
        </ul>
      ) : (
        <p class="rv-action-card__summary">No services in this proposal.</p>
      )}
    </>
  );
};

// request_appointment — a public booking-form submission (see
// src/web/public/booking-submit.ts): nested payload { source, slug,
// service:{name}, preferred_window_text, notes, contact:{name,email,phone_e164,
// ...}, meta:{...} }. Rendered as a plain to-do — who wants what, when, and how
// to reach them — never raw JSON. The `meta` blob (ip / user-agent / referer) is
// dropped: it's audit noise, not an operator to-do detail.
const BookingPreview: FC<{ action: Action }> = ({ action }) => {
  const p = action.payload as Record<string, unknown>;
  const contact = asRecord(p.contact);
  const service = asRecord(p.service);
  const name = readStr(contact.name);
  const email = readStr(contact.email);
  const phone = readStr(contact.phone_e164);
  const serviceName = readStr(service.name);
  const preferredWindow = readStr(p.preferred_window_text);
  const notes = readStr(p.notes);
  const source = readStr(p.source);
  const primary = name ?? email ?? '(no contact given)';
  const facts: DataListEntry[] = [{ term: 'Customer', value: recipientValue(action, primary) }];
  if (email !== undefined) facts.push({ term: 'Email', value: email, mono: true });
  if (phone !== undefined) facts.push({ term: 'Phone', value: phone, mono: true });
  if (serviceName !== undefined) facts.push({ term: 'Service', value: serviceName });
  if (preferredWindow !== undefined)
    facts.push({ term: 'Preferred window', value: preferredWindow });
  if (notes !== undefined) facts.push({ term: 'Notes', value: notes });
  if (source !== undefined) facts.push({ term: 'Source', value: humanizeKey(source) });
  return <DataList entries={facts} />;
};

// Unknown / future action type: render the payload readably rather than blank
// email fields, so the operator stays oriented until a native view is added.
// A nested object or array value is rendered as readable key/values or a list —
// NEVER a raw JSON blob dumped at the operator.
const GenericPreview: FC<{ action: Action }> = ({ action }) => {
  const entries: DataListEntry[] = Object.entries(action.payload).map(([key, value]) => ({
    term: humanizeKey(key),
    value: readableChild(value),
  }));
  if (entries.length === 0) {
    return <p class="rv-action-card__summary">No details on this action.</p>;
  }
  return <DataList entries={entries} />;
};

// The decision controls: real no-JS <form method="post"> posts that htmx also
// enhances (hx-post + hx-target swap this one card). Edit is a real <a href> to
// the full edit page that htmx swaps in place; hidden for a type with nothing to
// refine (a human-review flag — the operator just approves or rejects it).
const DecisionFooter: FC<{ action: Action; anchor: string; showEdit: boolean }> = ({
  action,
  anchor,
  showEdit,
}) => (
  <footer class="rv-action-card__actions">
    <form
      class="rv-action-card__action"
      method="post"
      action={`/operator/actions/${action.id}/approve`}
      hx-post={`/operator/actions/${action.id}/approve`}
      hx-target={`#${anchor}`}
      hx-swap="outerHTML"
    >
      <Button variant="primary" type="submit">
        Approve
      </Button>
    </form>
    <form
      class="rv-action-card__action"
      method="post"
      action={`/operator/actions/${action.id}/reject`}
      hx-post={`/operator/actions/${action.id}/reject`}
      hx-target={`#${anchor}`}
      hx-swap="outerHTML"
      hx-confirm={rejectConfirm(action.actionType)}
    >
      <Button variant="secondary" type="submit">
        Reject
      </Button>
    </form>
    {showEdit ? (
      <a
        class="rv-action-card__edit"
        href={`/operator/actions/${action.id}/edit-form`}
        hx-get={`/operator/actions/${action.id}/edit-form`}
        hx-target={`#${anchor}`}
        hx-swap="outerHTML"
      >
        Edit draft
      </a>
    ) : null}
  </footer>
);

// ---- per-type presentation helpers ----

const TYPE_LABELS: Readonly<Record<string, string>> = {
  send_email_reply: 'Email reply',
  send_appointment_confirmation: 'Appointment confirmation',
  send_faq_reply: 'FAQ reply',
  send_sms_reply: 'Text message',
  flag_for_human_review: 'Needs your decision',
  propose_pricing_model: 'Pricing model',
  request_appointment: 'Booking request',
  sync_booking_to_fsm: 'Booking sync',
  book_appointment: 'Book appointment',
  reschedule_appointment: 'Reschedule appointment',
  cancel_appointment: 'Cancel appointment',
  cancel_job: 'Cancel job',
};

/** A friendly, non-jargon label for an action type. */
function humanType(actionType: string): string {
  return TYPE_LABELS[actionType] ?? humanizeKey(actionType);
}

/** The card heading per kind — the email subject, a plain label otherwise. */
function cardTitle(action: Action, kind: PreviewKind): string {
  const p = action.payload as Record<string, unknown>;
  switch (kind) {
    case 'email':
      return readStr(p.subject) ?? '(no subject)';
    case 'sms':
      return 'Text message reply';
    case 'flag':
      return 'Reeve needs your decision';
    case 'pricing':
      return 'Proposed pricing model';
    case 'booking':
      return 'Booking request';
    default:
      return humanType(action.actionType);
  }
}

/** The review-class chip tone: quiet for routine/standard, louder as it rises. */
function reviewTone(rc: ReviewClass): BadgeTone {
  switch (rc) {
    case 'routine':
      return 'neutral';
    case 'standard':
      return 'info';
    case 'sensitive':
      return 'warning';
    case 'restricted':
      return 'danger';
  }
}

/** The reject-confirm prompt, phrased for what a reject actually means per type. */
function rejectConfirm(actionType: string): string {
  if (actionType === 'flag_for_human_review') {
    return 'Dismiss this? It leaves your queue with no further action from reeve.';
  }
  if (actionType === 'propose_pricing_model') {
    return "Reject this pricing model? It won't become your active pricing.";
  }
  return "Reject this draft? The customer won't receive a reply through reeve.";
}

/**
 * The recipient rendered as a link to the customer's history when the action
 * carries a customer id, otherwise plain text — never a dead link.
 */
function recipientValue(action: Action, label: string): Child {
  if (action.customerId !== null) {
    return <a href={`/operator/customers/${action.customerId}`}>{label}</a>;
  }
  return label;
}

function attachmentLabel(a: unknown): string {
  if (typeof a === 'string') return a;
  if (a !== null && typeof a === 'object') {
    const rec = a as Record<string, unknown>;
    const name = rec.name ?? rec.filename;
    if (typeof name === 'string') return name;
  }
  return 'attachment';
}

/** One readable line per pricing entry: "Drain unclog — USD 150.00 (hourly)". */
function pricingEntryLine(entry: unknown, currency: string): string {
  const e = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
  const name = typeof e.serviceName === 'string' ? e.serviceName : 'Service';
  const unit = typeof e.unit === 'string' ? e.unit : '';
  const amount = typeof e.amountCents === 'number' ? e.amountCents : null;
  const min = typeof e.amountMinCents === 'number' ? e.amountMinCents : null;
  const max = typeof e.amountMaxCents === 'number' ? e.amountMaxCents : null;
  let price: string;
  if (amount !== null) {
    price = formatMoney(amount, currency);
  } else if (min !== null && max !== null) {
    price = `${formatMoney(min, currency)}–${formatMoney(max, currency)}`;
  } else if (unit === 'by_quote') {
    price = 'by quote';
  } else {
    price = 'price not set';
  }
  const suffix = unit && unit !== 'flat' && unit !== 'by_quote' ? ` (${unit})` : '';
  return `${name} — ${price}${suffix}`;
}

function formatMoney(cents: number, currency: string): string {
  return `${currency} ${(cents / 100).toFixed(2)}`;
}

/** `service_name` → `Service name`; a readable label for an unknown payload key. */
function humanizeKey(key: string): string {
  const spaced = key.replace(/[_-]+/g, ' ').trim();
  return spaced.length === 0 ? key : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** A plain object (not null, not an array) or {} — for safe nested payload reads. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A stable, content-derived key (never the array index — biome noArrayIndexKey). */
function nodeKey(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return 'empty';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/**
 * Render any payload value READABLY — a primitive as text, an array as a list,
 * an object as a nested key/value DataList. NEVER a raw JSON blob dumped at the
 * operator (requirement: the generic fallback must not print JSON).
 */
function readableChild(value: unknown): Child {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value.length > 0 ? value : '—';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '—';
    return (
      <ul>
        {value.map((item) => (
          <li key={nodeKey(item)}>{readableChild(item)}</li>
        ))}
      </ul>
    );
  }
  const nested = Object.entries(asRecord(value)).map(([key, val]) => ({
    term: humanizeKey(key),
    value: readableChild(val),
  }));
  return nested.length > 0 ? <DataList entries={nested} /> : '—';
}

function readStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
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
      nav={<BackLink href="/operator/review-queue" label="Review queue" />}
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
  const anchor = cardId(action.id);
  const kind = previewKind(action.actionType);
  return (
    <article id={anchor} class="rv-action-card" data-status="held">
      <header class="rv-action-card__header">
        <div class="rv-action-card__heading">
          <p class="rv-action-card__kicker">Editing · {humanType(action.actionType)}</p>
          <h2 class="rv-action-card__title">{cardTitle(action, kind)}</h2>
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
        <EditFields action={action} kind={kind} />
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

// The editable fields per action type — Edit pre-populates the ACTUAL proposal.
// Email → To/Subject/Body; SMS → To/Message; everything else (pricing, an unknown
// type, or a directly-URL'd flag) → a single structured JSON field
// (name="_payload_json") pre-filled with the current proposal, which the /edit
// route parses as the whole payload. NEVER blank email inputs for a non-email
// action (the reported bug).
const EditFields: FC<{ action: Action; kind: PreviewKind }> = ({ action, kind }) => {
  const p = action.payload as Record<string, unknown>;
  if (kind === 'email') {
    return (
      <>
        <FormField id={`edit-to-${action.id}`} name="to" label="To" value={readStr(p.to) ?? ''} />
        <FormField
          id={`edit-subject-${action.id}`}
          name="subject"
          label="Subject"
          value={readStr(p.subject) ?? ''}
        />
        <Textarea
          id={`edit-body-${action.id}`}
          name="body"
          label="Body"
          value={readStr(p.body) ?? ''}
          rows={8}
        />
      </>
    );
  }
  if (kind === 'sms') {
    return (
      <>
        <FormField id={`edit-to-${action.id}`} name="to" label="To" value={readStr(p.to) ?? ''} />
        <Textarea
          id={`edit-body-${action.id}`}
          name="body"
          label="Message"
          value={readStr(p.body) ?? ''}
          rows={4}
        />
      </>
    );
  }
  return (
    <Textarea
      id={`edit-payload-${action.id}`}
      name="_payload_json"
      label="Proposal (JSON)"
      value={JSON.stringify(action.payloadFinal ?? action.payload, null, 2)}
      rows={16}
    />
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

function cardId(id: ActionId): string {
  return `action-${id}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Unknown error';
}
