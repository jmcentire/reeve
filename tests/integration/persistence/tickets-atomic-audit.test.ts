// SEQ10b: ticket mutations and their audit events must be atomic. The
// mutation and its event are now emitted on the SAME withTenant client via
// emitEventIn, so they commit (or roll back) together in one transaction —
// previously the audit went through appendEvent, which opened its OWN
// transaction, so a crash between the two commits could leave a ticket change
// with no audit (or an audit with no ticket change).
//
// Real Postgres, no DB mocks. These tests assert co-presence after success,
// that a failed mutation never leaves an orphan audit event, and that every
// ticket event lands in the tenant's single verifiable hash chain (evidence
// the audit was emitted inside the mutation's transaction).

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { verifyEventChain } from '../../../src/persistence/event-chain.js';
import { listEvents } from '../../../src/persistence/events.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { createTenant } from '../../../src/persistence/tenants.js';
import {
  type TicketId,
  assignTicket,
  createTicket,
  getTicketById,
  updateTicketStatus,
} from '../../../src/persistence/tickets.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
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
    name: `Atomic Audit ${Math.random().toString(36).slice(2, 8)}`,
    status: 'active',
    timezone: 'America/Chicago',
  });
  const operator = await createOperator(tenant.id, {
    email: `op-${Math.random().toString(36).slice(2, 6)}@example.com`,
    displayName: 'Op',
  });
  return { tenantId: tenant.id, operatorId: operator.id };
}

describe('ticket mutation + audit atomicity (SEQ10b)', () => {
  it('createTicket lands the ticket row and its audit event together', async () => {
    const { tenantId, operatorId } = await setupTenantWithOperator();
    const ticket = await createTicket(tenantId, {
      title: 'Follow up with Bob',
      createdByOperatorId: operatorId,
    });

    // Mutation is present.
    const fetched = mustBeDefined(await getTicketById(tenantId, ticket.id));
    expect(fetched.id).toBe(ticket.id);

    // Audit is present, exactly once, and points at the same ticket.
    const events = await listEvents(tenantId, { eventType: 'ticket_created' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.ticketId).toBe(ticket.id);
  });

  it('updateTicketStatus lands the status change and its audit event together', async () => {
    const { tenantId, operatorId } = await setupTenantWithOperator();
    const ticket = await createTicket(tenantId, { title: 'A', createdByOperatorId: operatorId });
    const updated = await updateTicketStatus(tenantId, ticket.id, { status: 'done', operatorId });

    expect(updated.status).toBe('done');
    expect(mustBeDefined(await getTicketById(tenantId, ticket.id)).status).toBe('done');

    const events = await listEvents(tenantId, { eventType: 'ticket_completed' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.ticketId).toBe(ticket.id);
  });

  it('assignTicket lands the owner change and its audit event together', async () => {
    const { tenantId, operatorId } = await setupTenantWithOperator();
    const ticket = await createTicket(tenantId, { title: 'A', createdByOperatorId: operatorId });
    const assigned = await assignTicket(tenantId, ticket.id, operatorId);

    expect(assigned.ownerId).toBe(operatorId);
    expect(mustBeDefined(await getTicketById(tenantId, ticket.id)).ownerId).toBe(operatorId);

    const events = await listEvents(tenantId, { eventType: 'ticket_assigned' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.ticketId).toBe(ticket.id);
  });

  it('a failed createTicket leaves no orphan audit event', async () => {
    // The title CHECK (length >= 1) rejects the INSERT; because the audit
    // shares the mutation's transaction, no ticket_created event may survive.
    const { tenantId, operatorId } = await setupTenantWithOperator();
    await expect(
      createTicket(tenantId, { title: '', createdByOperatorId: operatorId }),
    ).rejects.toThrow();

    const events = await listEvents(tenantId, { eventType: 'ticket_created' });
    expect(events).toHaveLength(0);
  });

  it('a failed updateTicketStatus (unknown ticket) leaves no orphan audit event', async () => {
    const { tenantId, operatorId } = await setupTenantWithOperator();
    await expect(
      updateTicketStatus(tenantId, '00000000-0000-0000-0000-000000000000' as TicketId, {
        status: 'done',
        operatorId,
      }),
    ).rejects.toThrow();

    const completed = await listEvents(tenantId, { eventType: 'ticket_completed' });
    expect(completed).toHaveLength(0);
  });

  it('every ticket audit event joins the tenant hash chain and it verifies intact', async () => {
    // emitEventIn extends the per-tenant chain inside the mutation transaction.
    // After a create → status-change → assign sequence, the chain must verify
    // with no tamper and no orphan links — evidence the audit rows were emitted
    // in-transaction and not on a separate connection.
    const { tenantId, operatorId } = await setupTenantWithOperator();
    const ticket = await createTicket(tenantId, {
      title: 'Chain',
      createdByOperatorId: operatorId,
    });
    await updateTicketStatus(tenantId, ticket.id, { status: 'in_progress', operatorId });
    await assignTicket(tenantId, ticket.id, operatorId);

    const result = await verifyEventChain(tenantId);
    expect(result.tamperedAtEventId).toBeNull();
    expect(result.tamperedReason).toBeNull();
    // ticket_created + ticket_assigned (in_progress) + ticket_assigned = 3.
    expect(result.chainedEvents).toBe(3);
  });
});
