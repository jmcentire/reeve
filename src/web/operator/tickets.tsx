// Operator ticketing UI. v0.6 companion surface to the action review
// queue: where actions are draftable agent proposals, tickets are
// operator follow-ups (remind a customer, order parts, renew TCPA
// consent, schedule an inspection in 90 days).
//
// Server-rendered Hono JSX + HTMX + Tailwind CDN, matching the
// review-queue convention. Each ticket has a card; status updates
// swap the card in place via HTMX so the operator stays on the
// list view while triaging.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import type { OperatorRole } from '../../domain/types.js';
import { operatorId as toOperatorId } from '../../domain/types.js';
import { isUuid } from '../../domain/uuid.js';
import { getOperatorById } from '../../persistence/operators.js';
import {
  type Ticket,
  type TicketId,
  type TicketPriority,
  type TicketStatus,
  assignTicket,
  createTicket,
  getTicketById,
  listTickets,
  ticketId as toTicketId,
  updateTicketStatus,
} from '../../persistence/tickets.js';
import { requireAuth, requireRole } from '../auth/middleware.js';

// Tickets are operator work items (follow-ups, reminders, parts orders).
// Creating and mutating them is a work-shaped action, so the mutation
// routes are gated to the work-action roles from operator-authority.ts
// (owner / journeyman / apprentice). read_only proposes nothing and
// bookkeeper handles money, not customer-facing work, so both are 403'd.
const TICKET_MUTATION_ROLES: readonly OperatorRole[] = ['owner', 'journeyman', 'apprentice'];

export function ticketsRoutes(): Hono {
  const app = new Hono();

  // GET /operator/tickets — list view, optional status filter.
  app.get('/operator/tickets', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const statusFilter = c.req.query('status') as TicketStatus | undefined;
    const tickets = await listTickets(auth.tenantId, {
      ...(statusFilter ? { status: statusFilter } : {}),
    });
    return c.html(
      <TicketsPage
        tickets={tickets}
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
        currentFilter={statusFilter ?? null}
      />,
    );
  });

  // GET /operator/tickets/new — create form (full page).
  app.get('/operator/tickets/new', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    return c.html(<NewTicketPage operatorName={auth.operator.displayName} />);
  });

  // POST /operator/tickets — create.
  app.post('/operator/tickets', async (c) => {
    const auth = requireRole(c, TICKET_MUTATION_ROLES);
    if (auth instanceof Response) return auth;
    const form = await c.req.formData();
    const title = readString(form.get('title'));
    if (!title || title.length < 1) {
      return c.html(<ErrorFragment message="Title is required." />, 400);
    }
    const priority = (readString(form.get('priority')) ?? 'medium') as TicketPriority;
    const description = readString(form.get('description'));
    const dueDateStr = readString(form.get('due_date'));
    const dueDate =
      dueDateStr && /^\d{4}-\d{2}-\d{2}$/.test(dueDateStr)
        ? new Date(`${dueDateStr}T12:00:00Z`)
        : null;

    const ticket = await createTicket(auth.tenantId, {
      title,
      ...(description ? { description } : {}),
      priority,
      ...(dueDate ? { dueDate } : {}),
      createdByOperatorId: auth.operator.id,
    });
    return c.redirect(`/operator/tickets/${ticket.id}`);
  });

  // GET /operator/tickets/:id — detail page.
  app.get('/operator/tickets/:id', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    const id = toTicketId(c.req.param('id'));
    const ticket = await getTicketById(auth.tenantId, id);
    if (!ticket) return c.html(<NotFoundFragment />, 404);
    return c.html(
      <TicketDetailPage
        ticket={ticket}
        operatorName={auth.operator.displayName}
        operatorRole={auth.operator.role}
      />,
    );
  });

  // POST /operator/tickets/:id/status — change status (HTMX swap).
  app.post('/operator/tickets/:id/status', async (c) => {
    const auth = requireRole(c, TICKET_MUTATION_ROLES);
    if (auth instanceof Response) return auth;
    const id = toTicketId(c.req.param('id'));
    const form = await c.req.formData();
    const next = readString(form.get('status')) as TicketStatus | undefined;
    if (!next || !['open', 'in_progress', 'done', 'cancelled'].includes(next)) {
      return c.html(<ErrorFragment message="Invalid status." />, 400);
    }
    const reason = readString(form.get('reason'));
    try {
      const updated = await updateTicketStatus(auth.tenantId, id, {
        status: next,
        operatorId: auth.operator.id,
        ...(reason ? { cancellationReason: reason } : {}),
      });
      return c.html(<TicketCard ticket={updated} role={auth.operator.role} />);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.html(<ErrorFragment message={msg} />, 409);
    }
  });

  // POST /operator/tickets/:id/assign — assign owner (HTMX swap).
  app.post('/operator/tickets/:id/assign', async (c) => {
    const auth = requireRole(c, TICKET_MUTATION_ROLES);
    if (auth instanceof Response) return auth;
    const id = toTicketId(c.req.param('id'));
    const form = await c.req.formData();
    const ownerIdRaw = readString(form.get('owner_id'));
    if (!ownerIdRaw) {
      // "Assign to me" path when owner_id is omitted.
      const updated = await assignTicket(auth.tenantId, id, auth.operator.id);
      return c.html(<TicketCard ticket={updated} role={auth.operator.role} />);
    }
    // Validate the target operator id: reject malformed ids and — critically
    // — ids that do not resolve to an operator in THIS tenant. assignTicket's
    // UPDATE would otherwise write an arbitrary owner_id (an FK to operators
    // is not RLS-scoped), letting a caller point a ticket at a foreign-tenant
    // operator. getOperatorById is tenant-scoped via withTenant/RLS, so a
    // foreign id resolves to null and is refused here.
    if (!isUuid(ownerIdRaw)) {
      return c.html(<ErrorFragment message="Invalid operator id." />, 400);
    }
    const ownerId = toOperatorId(ownerIdRaw);
    const target = await getOperatorById(auth.tenantId, ownerId);
    if (!target) {
      return c.html(<ErrorFragment message="Operator not found on this tenant." />, 404);
    }
    const updated = await assignTicket(auth.tenantId, id, ownerId);
    return c.html(<TicketCard ticket={updated} role={auth.operator.role} />);
  });

  return app;
}

// ---- Helpers ----

function readString(v: FormDataEntryValue | null): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const ticketCardId = (id: TicketId): string => `ticket-${id}`;

function priorityClass(p: TicketPriority): string {
  switch (p) {
    case 'urgent':
      return 'bg-red-100 text-red-900 ring-red-200';
    case 'high':
      return 'bg-amber-100 text-amber-900 ring-amber-200';
    case 'medium':
      return 'bg-stone-100 text-stone-700 ring-stone-200';
    case 'low':
      return 'bg-slate-100 text-slate-600 ring-slate-200';
  }
}

function statusClass(s: TicketStatus): string {
  switch (s) {
    case 'open':
      return 'bg-emerald-50 text-emerald-900 ring-emerald-200';
    case 'in_progress':
      return 'bg-amber-50 text-amber-900 ring-amber-200';
    case 'done':
      return 'bg-stone-100 text-stone-600 ring-stone-200';
    case 'cancelled':
      return 'bg-stone-100 text-stone-500 line-through ring-stone-200';
  }
}

function statusLabel(s: TicketStatus): string {
  return s.replace('_', ' ');
}

function formatDate(d: Date | null): string {
  if (!d) return '';
  return d.toISOString().slice(0, 10);
}

// ---- Components ----

const TicketsPage: FC<{
  tickets: readonly Ticket[];
  operatorName: string;
  operatorRole: OperatorRole;
  currentFilter: TicketStatus | null;
}> = ({ tickets, operatorName, operatorRole, currentFilter }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Tickets · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@2.0.3" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto max-w-4xl px-4 py-8">
        <header class="flex items-baseline justify-between">
          <div>
            <h1 class="text-2xl font-semibold">Tickets</h1>
            <p class="mt-1 text-sm text-stone-600">
              Follow-ups, reminders, and parts orders. Things that aren't a draftable reply but
              still need your attention.
            </p>
          </div>
          <span class="text-sm text-stone-500">
            Signed in as {operatorName} · {operatorRole.replace('_', ' ')}
          </span>
        </header>

        <div class="mt-6 flex items-center gap-3">
          <FilterLink filter={null} current={currentFilter} label="All" />
          <FilterLink filter="open" current={currentFilter} label="Open" />
          <FilterLink filter="in_progress" current={currentFilter} label="In progress" />
          <FilterLink filter="done" current={currentFilter} label="Done" />
          <FilterLink filter="cancelled" current={currentFilter} label="Cancelled" />
          <span class="ml-auto">
            <a
              href="/operator/tickets/new"
              class="inline-block rounded-md bg-stone-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-stone-800"
            >
              New ticket
            </a>
          </span>
        </div>

        {tickets.length === 0 ? (
          <p class="mt-8 text-center text-sm italic text-stone-500">
            No tickets {currentFilter ? `with status "${statusLabel(currentFilter)}"` : 'yet'}.
          </p>
        ) : (
          <ul class="mt-6 flex flex-col gap-3">
            {tickets.map((t) => (
              <li key={t.id} id={ticketCardId(t.id)}>
                <TicketCard ticket={t} role={operatorRole} />
              </li>
            ))}
          </ul>
        )}

        <p class="mt-8 text-xs text-stone-500">
          <a href="/operator/dashboard" class="hover:underline">
            ← Dashboard
          </a>
          {' · '}
          <a href="/operator/review-queue" class="hover:underline">
            Review queue
          </a>
        </p>
      </main>
    </body>
  </html>
);

const FilterLink: FC<{
  filter: TicketStatus | null;
  current: TicketStatus | null;
  label: string;
}> = ({ filter, current, label }) => {
  const active = filter === current;
  const href = filter ? `/operator/tickets?status=${filter}` : '/operator/tickets';
  return (
    <a
      href={href}
      class={
        active
          ? 'rounded-md bg-stone-900 px-2.5 py-1 text-xs font-medium text-white'
          : 'rounded-md px-2.5 py-1 text-xs font-medium text-stone-600 hover:bg-stone-200'
      }
    >
      {label}
    </a>
  );
};

const TicketCard: FC<{ ticket: Ticket; role: OperatorRole }> = ({ ticket, role: _role }) => {
  return (
    <article
      id={ticketCardId(ticket.id)}
      class="rounded-lg border border-stone-200 bg-white p-4 shadow-sm"
    >
      <header class="flex items-baseline justify-between gap-3">
        <div class="flex items-center gap-2">
          <span
            class={`rounded px-2 py-0.5 text-xs ring-1 ring-inset ${priorityClass(ticket.priority)}`}
          >
            {ticket.priority}
          </span>
          <span
            class={`rounded px-2 py-0.5 text-xs ring-1 ring-inset ${statusClass(ticket.status)}`}
          >
            {statusLabel(ticket.status)}
          </span>
        </div>
        {ticket.dueDate ? (
          <span class="text-xs text-stone-500">due {formatDate(ticket.dueDate)}</span>
        ) : null}
      </header>
      <h2 class="mt-2 text-base font-semibold">
        <a href={`/operator/tickets/${ticket.id}`} class="hover:underline">
          {ticket.title}
        </a>
      </h2>
      {ticket.description ? (
        <p class="mt-1 text-sm text-stone-600 whitespace-pre-line">{ticket.description}</p>
      ) : null}

      {ticket.status === 'open' || ticket.status === 'in_progress' ? (
        <div class="mt-3 flex flex-wrap gap-2">
          {ticket.status === 'open' ? (
            <StatusButton ticketId={ticket.id} next="in_progress" label="Start" />
          ) : null}
          <StatusButton ticketId={ticket.id} next="done" label="Done" />
          <CancelButton ticketId={ticket.id} />
        </div>
      ) : null}
    </article>
  );
};

const StatusButton: FC<{ ticketId: TicketId; next: TicketStatus; label: string }> = ({
  ticketId,
  next,
  label,
}) => (
  <button
    type="button"
    hx-post={`/operator/tickets/${ticketId}/status`}
    hx-vals={`{"status":"${next}"}`}
    hx-target={`#${ticketCardId(ticketId)}`}
    hx-swap="outerHTML"
    class="rounded-md bg-stone-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-stone-800"
  >
    {label}
  </button>
);

const CancelButton: FC<{ ticketId: TicketId }> = ({ ticketId }) => (
  <form
    hx-post={`/operator/tickets/${ticketId}/status`}
    hx-target={`#${ticketCardId(ticketId)}`}
    hx-swap="outerHTML"
    class="inline-flex items-center gap-2"
  >
    <input type="hidden" name="status" value="cancelled" />
    <input
      type="text"
      name="reason"
      placeholder="reason (optional)"
      class="w-32 rounded-md border border-stone-300 px-2 py-1 text-xs"
    />
    <button
      type="submit"
      class="rounded-md border border-stone-300 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
    >
      Cancel
    </button>
  </form>
);

const NewTicketPage: FC<{ operatorName: string }> = ({ operatorName }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>New ticket · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto max-w-2xl px-4 py-8">
        <header class="flex items-baseline justify-between">
          <h1 class="text-2xl font-semibold">New ticket</h1>
          <span class="text-sm text-stone-500">{operatorName}</span>
        </header>
        <form action="/operator/tickets" method="post" class="mt-6 flex flex-col gap-4">
          <label class="flex flex-col gap-1">
            <span class="text-sm font-medium text-stone-700">Title</span>
            <input
              type="text"
              name="title"
              required
              maxLength={200}
              class="rounded-md border border-stone-300 px-3 py-2 text-base"
              placeholder="Follow up with Bob about water-heater warranty"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-sm font-medium text-stone-700">Description</span>
            <textarea
              name="description"
              rows={4}
              class="rounded-md border border-stone-300 px-3 py-2 text-sm"
              placeholder="Optional context: customer name, prior conversation, what to check, who to call."
            />
          </label>
          <div class="grid grid-cols-2 gap-4">
            <label class="flex flex-col gap-1">
              <span class="text-sm font-medium text-stone-700">Priority</span>
              <select name="priority" class="rounded-md border border-stone-300 px-3 py-2 text-sm">
                <option value="low">Low</option>
                <option value="medium" selected>
                  Medium
                </option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </label>
            <label class="flex flex-col gap-1">
              <span class="text-sm font-medium text-stone-700">Due date</span>
              <input
                type="date"
                name="due_date"
                class="rounded-md border border-stone-300 px-3 py-2 text-sm"
              />
            </label>
          </div>
          <div class="flex items-center gap-2">
            <button
              type="submit"
              class="rounded-md bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
            >
              Create ticket
            </button>
            <a
              href="/operator/tickets"
              class="rounded-md border border-stone-300 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-100"
            >
              Cancel
            </a>
          </div>
        </form>
      </main>
    </body>
  </html>
);

const TicketDetailPage: FC<{
  ticket: Ticket;
  operatorName: string;
  operatorRole: OperatorRole;
}> = ({ ticket, operatorName, operatorRole }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{ticket.title} · Tickets · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
      <script src="https://unpkg.com/htmx.org@2.0.3" />
    </head>
    <body class="bg-stone-50 text-stone-900 antialiased">
      <main class="mx-auto max-w-3xl px-4 py-8">
        <p class="text-xs text-stone-500">
          <a href="/operator/tickets" class="hover:underline">
            ← Tickets
          </a>
          {' · '}
          {operatorName} · {operatorRole.replace('_', ' ')}
        </p>
        <div class="mt-3" id={ticketCardId(ticket.id)}>
          <TicketCard ticket={ticket} role={operatorRole} />
        </div>

        <section class="mt-6 grid grid-cols-2 gap-4 rounded-lg border border-stone-200 bg-white p-4 text-sm">
          <div>
            <span class="block text-xs font-medium uppercase tracking-wide text-stone-500">
              Created
            </span>
            <span class="text-stone-900">
              {ticket.createdAt.toISOString().slice(0, 16).replace('T', ' ')}
            </span>
          </div>
          <div>
            <span class="block text-xs font-medium uppercase tracking-wide text-stone-500">
              Updated
            </span>
            <span class="text-stone-900">
              {ticket.updatedAt.toISOString().slice(0, 16).replace('T', ' ')}
            </span>
          </div>
          <div>
            <span class="block text-xs font-medium uppercase tracking-wide text-stone-500">
              Owner
            </span>
            <span class="text-stone-900">{ticket.ownerId ?? 'unassigned'}</span>
          </div>
          <div>
            <span class="block text-xs font-medium uppercase tracking-wide text-stone-500">
              Customer
            </span>
            <span class="text-stone-900">{ticket.customerId ?? '—'}</span>
          </div>
          {ticket.completedAt ? (
            <div class="col-span-2">
              <span class="block text-xs font-medium uppercase tracking-wide text-stone-500">
                Completed
              </span>
              <span class="text-stone-900">
                {ticket.completedAt.toISOString().slice(0, 16).replace('T', ' ')}
              </span>
            </div>
          ) : null}
          {ticket.cancellationReason ? (
            <div class="col-span-2">
              <span class="block text-xs font-medium uppercase tracking-wide text-stone-500">
                Cancellation reason
              </span>
              <span class="text-stone-900">{ticket.cancellationReason}</span>
            </div>
          ) : null}
        </section>
      </main>
    </body>
  </html>
);

const NotFoundFragment: FC = () => (
  <div class="rounded-lg border border-stone-200 bg-white p-4 text-sm text-stone-600">
    Ticket not found, or it belongs to another tenant.
  </div>
);

const ErrorFragment: FC<{ message: string }> = ({ message }) => (
  <div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">{message}</div>
);
