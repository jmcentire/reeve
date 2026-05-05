// Integration tests for the analyst projections — the read-only
// aggregations the business-analyst agent's tools call into. Real
// Postgres; we seed actions / customers / payments / tickets and
// verify the aggregate shape.

import { afterAll, describe, expect, it } from 'vitest';
import {
  actionThroughput,
  customerCount,
  openTicketsSummary,
  queueDepth,
  revenueSummary,
} from '../../../src/persistence/analyst-projections.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createAction } from '../../../src/persistence/actions.js';
import { upsertExternalPayment } from '../../../src/persistence/external-payments.js';
import { createTicket } from '../../../src/persistence/tickets.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

// Seed a customer the simplest way: direct INSERT under tenant
// context. Keeps the tests tight and avoids pulling in the full
// inbound message pipeline just to land a row.
async function seedCustomer(
  tenantId: import('../../../src/domain/types.js').TenantId,
  email: string,
  daysAgo = 0,
): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO customers (tenant_id, display_name, created_at)
       VALUES ($1, $2, now() - ($3::int || ' days')::interval)`,
      [tenantId, email, daysAgo],
    );
  });
}

describe('queueDepth', () => {
  it('groups pending actions by review_class and action_type', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'qowner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.7,
      payload: {},
    });
    await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_sms_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: {},
    });
    await createAction(tenant.id, {
      proposedBy: 'operator-facing',
      actionType: 'issue_refund',
      reviewClass: 'sensitive',
      confidence: 0.5,
      payload: {},
    });
    const depth = await queueDepth(tenant.id);
    expect(depth.total).toBe(3);
    expect(depth.byReviewClass).toEqual({
      routine: 1,
      standard: 1,
      sensitive: 1,
    });
    expect(depth.byActionType.send_email_reply).toBe(1);
    expect(depth.byActionType.send_sms_reply).toBe(1);
    expect(depth.byActionType.issue_refund).toBe(1);
  });

  it('returns zeros for a tenant with no pending actions', async () => {
    const tenant = await createTestTenant();
    const depth = await queueDepth(tenant.id);
    expect(depth.total).toBe(0);
    expect(depth.byReviewClass).toEqual({});
  });
});

describe('customerCount', () => {
  it('reports total + new-within-window correctly', async () => {
    const tenant = await createTestTenant();
    await seedCustomer(tenant.id, 'fresh@example.com', 5);
    await seedCustomer(tenant.id, 'recent@example.com', 25);
    await seedCustomer(tenant.id, 'old@example.com', 200);
    const counts = await customerCount(tenant.id, 30);
    expect(counts.total).toBe(3);
    expect(counts.newWithinDays).toBe(2);
    expect(counts.windowDays).toBe(30);
  });

  it('isolates by tenant', async () => {
    const a = await createTestTenant('cust-a');
    const b = await createTestTenant('cust-b');
    await seedCustomer(a.id, 'in-a@example.com', 1);
    await seedCustomer(b.id, 'in-b@example.com', 1);
    const ca = await customerCount(a.id);
    const cb = await customerCount(b.id);
    expect(ca.total).toBe(1);
    expect(cb.total).toBe(1);
  });
});

describe('revenueSummary', () => {
  it('sums succeeded payments and reports refunds separately', async () => {
    const tenant = await createTestTenant();
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'pi_1',
      customerId: null,
      externalCustomerId: null,
      amountCents: 10_000,
      currency: 'USD',
      status: 'succeeded',
      description: null,
      occurredAt: new Date(),
      refundedAmountCents: 0,
      raw: {},
    });
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'pi_2',
      customerId: null,
      externalCustomerId: null,
      amountCents: 5_000,
      currency: 'USD',
      status: 'succeeded',
      description: null,
      occurredAt: new Date(),
      refundedAmountCents: 1_500,
      raw: {},
    });
    // A failed payment shouldn't contribute to gross.
    await upsertExternalPayment(tenant.id, {
      externalVendor: 'stripe',
      externalId: 'pi_3',
      customerId: null,
      externalCustomerId: null,
      amountCents: 99_999,
      currency: 'USD',
      status: 'failed',
      description: null,
      occurredAt: new Date(),
      refundedAmountCents: 0,
      raw: {},
    });
    const summary = await revenueSummary(tenant.id, 30);
    expect(summary.grossCents).toBe(15_000);
    expect(summary.refundedCents).toBe(1_500);
    expect(summary.netCents).toBe(13_500);
    expect(summary.paymentCount).toBe(2);
    expect(summary.currency).toBe('USD');
  });

  it('returns zeros for an empty tenant', async () => {
    const tenant = await createTestTenant();
    const summary = await revenueSummary(tenant.id);
    expect(summary.grossCents).toBe(0);
    expect(summary.netCents).toBe(0);
    expect(summary.paymentCount).toBe(0);
  });
});

describe('openTicketsSummary', () => {
  it('counts open + in_progress only, grouped by priority', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'tkt-owner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    await createTicket(tenant.id, {
      title: 'Open high',
      priority: 'high',
      ownerId: owner.id,
    });
    await createTicket(tenant.id, {
      title: 'Open medium',
      priority: 'medium',
      ownerId: owner.id,
    });
    const closed = await createTicket(tenant.id, {
      title: 'will-close',
      priority: 'low',
      ownerId: owner.id,
    });
    // Close one to verify it's excluded.
    await withTenant(tenant.id, async (client) => {
      await client.query(`UPDATE tickets SET status = 'done' WHERE id = $1`, [closed.id]);
    });
    const summary = await openTicketsSummary(tenant.id);
    expect(summary.total).toBe(2);
    expect(summary.byPriority).toEqual({ high: 1, medium: 1 });
  });
});

describe('actionThroughput', () => {
  it('groups recent actions by disposition', async () => {
    const tenant = await createTestTenant();
    await createOperator(tenant.id, {
      email: 'thr-owner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.7,
      payload: {},
    });
    await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.99,
      payload: {},
      disposition: 'approved',
    });
    const t = await actionThroughput(tenant.id, 7);
    expect(t.total).toBe(2);
    expect(t.byDisposition.pending).toBe(1);
    expect(t.byDisposition.approved).toBe(1);
  });
});
