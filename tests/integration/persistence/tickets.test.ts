// Tickets persistence integration tests. Exercises the v0.6 operator
// ticket entity end-to-end: create / list / status transitions /
// assignment / event emission / RLS isolation.

import { afterAll, describe, expect, it } from 'vitest';
import { createAction } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { createTenant } from '../../../src/persistence/tenants.js';
import {
  type TicketId,
  assignTicket,
  createTicket,
  ensureOpenTicketByActionId,
  findOpenTicketByActionId,
  getTicketById,
  listTickets,
  updateTicketStatus,
} from '../../../src/persistence/tickets.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

async function setupTenantWithOperator(): Promise<{
  tenantId: import('../../../src/domain/types.js').TenantId;
  operatorId: import('../../../src/domain/types.js').OperatorId;
}> {
  const tenant = await createTenant({
    name: `Ticket Test ${Math.random().toString(36).slice(2, 8)}`,
    status: 'active',
    timezone: 'America/Chicago',
  });
  const operator = await createOperator(tenant.id, {
    email: `op-${Math.random().toString(36).slice(2, 6)}@example.com`,
    displayName: 'Op',
  });
  return { tenantId: tenant.id, operatorId: operator.id };
}

describe('tickets persistence', () => {
  describe('createTicket', () => {
    it('creates a minimal open ticket with default priority', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      const t = await createTicket(tenantId, {
        title: 'Follow up with Bob next week',
        createdByOperatorId: operatorId,
      });
      expect(t.title).toBe('Follow up with Bob next week');
      expect(t.status).toBe('open');
      expect(t.priority).toBe('medium');
      expect(t.tenantId).toBe(tenantId);
    });

    it('emits a ticket_created event', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      await createTicket(tenantId, { title: 'A', createdByOperatorId: operatorId });
      const events = await listEvents(tenantId, { eventType: 'ticket_created' });
      expect(events).toHaveLength(1);
      expect(events[0]?.actor).toBe(operatorId);
    });

    it('accepts due-date and high priority', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      // DATE column is timezone-naïve; use a noon UTC instant to avoid
      // local-time shift on round-trip.
      const due = new Date('2026-12-31T12:00:00Z');
      const t = await createTicket(tenantId, {
        title: 'Urgent renew',
        priority: 'urgent',
        dueDate: due,
        createdByOperatorId: operatorId,
      });
      expect(t.priority).toBe('urgent');
      expect(t.dueDate).not.toBeNull();
    });

    it('coalesces concurrent remediation-ticket creation for one action', async () => {
      const { tenantId } = await setupTenantWithOperator();
      const action = await createAction(tenantId, {
        proposedBy: 'receptionist',
        actionType: 'send_email_reply',
        reviewClass: 'standard',
        confidence: 0.9,
        payload: { to: 'a@example.com', subject: 'Hi', body: 'Hello' },
      });

      const [first, second] = await Promise.all([
        ensureOpenTicketByActionId(tenantId, action.id, {
          title: 'Policy check blocked send_email_reply',
          priority: 'high',
        }),
        ensureOpenTicketByActionId(tenantId, action.id, {
          title: 'Policy check blocked send_email_reply',
          priority: 'high',
        }),
      ]);

      expect(first.ticket.id).toBe(second.ticket.id);
      expect([first.created, second.created].sort()).toEqual([false, true]);
      const found = await findOpenTicketByActionId(tenantId, action.id);
      expect(found?.id).toBe(first.ticket.id);
      expect((await listTickets(tenantId)).filter((t) => t.actionId === action.id)).toHaveLength(1);
    });
  });

  describe('listTickets', () => {
    it('returns tenant-scoped tickets sorted by priority then due', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      await createTicket(tenantId, {
        title: 'low item',
        priority: 'low',
        createdByOperatorId: operatorId,
      });
      await createTicket(tenantId, {
        title: 'urgent item',
        priority: 'urgent',
        createdByOperatorId: operatorId,
      });
      await createTicket(tenantId, {
        title: 'med item',
        priority: 'medium',
        createdByOperatorId: operatorId,
      });
      const list = await listTickets(tenantId);
      expect(list.map((t) => t.priority)).toEqual(['urgent', 'medium', 'low']);
    });

    it('filters by status', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      const open = await createTicket(tenantId, { title: 'open', createdByOperatorId: operatorId });
      const done = await createTicket(tenantId, { title: 'done', createdByOperatorId: operatorId });
      await updateTicketStatus(tenantId, done.id, { status: 'done', operatorId });
      const onlyOpen = await listTickets(tenantId, { status: 'open' });
      expect(onlyOpen.map((t) => t.id)).toEqual([open.id]);
    });

    it('filters by owner', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      // Second tenant for the comparison owner since one tenant only
      // allows one owner-role operator. listTickets is tenant-scoped
      // anyway, so we make a *different* operator on a different
      // tenant — owner-id comparison still works without violating
      // the operators_one_owner_per_tenant constraint.
      const t2 = await createTenant({
        name: `Sibling ${Math.random().toString(36).slice(2, 6)}`,
        status: 'active',
        timezone: 'America/Chicago',
      });
      const op2 = await createOperator(t2.id, {
        email: `op2-${Math.random().toString(36).slice(2, 6)}@example.com`,
        displayName: 'Op2',
      });
      const a = await createTicket(tenantId, {
        title: 'mine',
        ownerId: operatorId,
        createdByOperatorId: operatorId,
      });
      // Ticket with a "wrong" ownerId — points at op2 from another tenant.
      // Tenant-1 listing with owner=operatorId should only see `a`.
      await createTicket(tenantId, {
        title: 'unmatched-owner',
        ownerId: op2.id,
        createdByOperatorId: operatorId,
      });
      const list = await listTickets(tenantId, { ownerId: operatorId });
      expect(list.map((t) => t.id)).toEqual([a.id]);
    });

    it('isolates tickets across tenants (RLS)', async () => {
      const { tenantId: t1, operatorId: op1 } = await setupTenantWithOperator();
      const { tenantId: t2, operatorId: op2 } = await setupTenantWithOperator();
      await createTicket(t1, { title: 'tenant-1 ticket', createdByOperatorId: op1 });
      await createTicket(t2, { title: 'tenant-2 ticket', createdByOperatorId: op2 });
      const t1List = await listTickets(t1);
      const t2List = await listTickets(t2);
      expect(t1List.every((x) => x.tenantId === t1)).toBe(true);
      expect(t2List.every((x) => x.tenantId === t2)).toBe(true);
      expect(t1List.length).toBe(1);
      expect(t2List.length).toBe(1);
    });
  });

  describe('updateTicketStatus', () => {
    it('moves to in_progress without setting completed/cancelled', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      const t = await createTicket(tenantId, { title: 'A', createdByOperatorId: operatorId });
      const updated = await updateTicketStatus(tenantId, t.id, {
        status: 'in_progress',
        operatorId,
      });
      expect(updated.status).toBe('in_progress');
      expect(updated.completedAt).toBeNull();
      expect(updated.cancelledAt).toBeNull();
    });

    it('sets completedAt when moving to done and emits ticket_completed', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      const t = await createTicket(tenantId, { title: 'A', createdByOperatorId: operatorId });
      const updated = await updateTicketStatus(tenantId, t.id, { status: 'done', operatorId });
      expect(updated.completedAt).not.toBeNull();
      const events = await listEvents(tenantId, { eventType: 'ticket_completed' });
      expect(events).toHaveLength(1);
    });

    it('captures cancellation reason when cancelling', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      const t = await createTicket(tenantId, { title: 'A', createdByOperatorId: operatorId });
      const updated = await updateTicketStatus(tenantId, t.id, {
        status: 'cancelled',
        operatorId,
        cancellationReason: 'no longer relevant',
      });
      expect(updated.status).toBe('cancelled');
      expect(updated.cancelledAt).not.toBeNull();
      expect(updated.cancellationReason).toBe('no longer relevant');
    });
  });

  describe('assignTicket', () => {
    it('sets ownerId and emits ticket_assigned', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      const t = await createTicket(tenantId, {
        title: 'unassigned',
        createdByOperatorId: operatorId,
      });
      expect(t.ownerId).toBeNull();
      const updated = await assignTicket(tenantId, t.id, operatorId);
      expect(updated.ownerId).toBe(operatorId);
      const events = await listEvents(tenantId, { eventType: 'ticket_assigned' });
      expect(events).toHaveLength(1);
    });
  });

  describe('getTicketById', () => {
    it('round-trips a ticket', async () => {
      const { tenantId, operatorId } = await setupTenantWithOperator();
      const t = await createTicket(tenantId, { title: 'A', createdByOperatorId: operatorId });
      const fetched = await getTicketById(tenantId, t.id);
      expect(fetched?.id).toBe(t.id);
    });

    it('returns null for unknown id', async () => {
      const { tenantId } = await setupTenantWithOperator();
      const result = await getTicketById(
        tenantId,
        '00000000-0000-0000-0000-000000000000' as TicketId,
      );
      expect(result).toBeNull();
    });
  });
});
