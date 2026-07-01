// Right-to-erasure must not leak back through the few-shot demo corpus.
//
// deleteCustomerData anonymizes a deleted customer's actions by setting
// actions.customer_id = NULL while deliberately keeping payload /
// payload_final intact (the row doubles as a tax/audit record). A NULL
// customer_id is therefore the erasure signature. getRelevantDemonstrations
// pulls operator-approved/edited action bodies as tenant-wide few-shot
// examples; if it did not exclude anonymized rows, an erased customer's
// message body would resurface in every subsequent draft — leaking PII the
// operator was legally required to delete. These tests pin the exclusion.

import { afterAll, describe, expect, it } from 'vitest';
import type { CustomerId, TenantId } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { getRelevantDemonstrations } from '../../../src/persistence/demonstrations.js';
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

const ACTION_TYPE = 'send_email_reply';

async function insertDecidedAction(args: {
  tenantId: TenantId;
  customerId: CustomerId | null;
  body: string;
  disposition?: 'approved' | 'edited';
}): Promise<void> {
  await withTenant(args.tenantId, async (client) => {
    await client.query(
      `INSERT INTO actions (
          tenant_id, proposed_by, action_type, review_class, confidence,
          payload, disposition, decided_at, customer_id
        )
        VALUES ($1, 'receptionist', $2, 'routine', 0.9, $3, $4, now(), $5)`,
      [
        args.tenantId,
        ACTION_TYPE,
        { body: args.body },
        args.disposition ?? 'approved',
        args.customerId,
      ],
    );
  });
}

function bodies(demos: readonly { draftInput: Record<string, unknown> }[]): string[] {
  return demos.map((d) => (typeof d.draftInput.body === 'string' ? d.draftInput.body : ''));
}

describe('getRelevantDemonstrations excludes anonymized (erased-customer) rows', () => {
  it('does not surface a NULL-customer action body in the recency pool', async () => {
    const tenant = await createTestTenant();
    const live = await findOrCreateCustomerByEmail(tenant.id, 'live@customer.example');

    const liveBody = 'Happy to swing by Tuesday to clear the kitchen drain.';
    const erasedBody = 'ERASED: sensitive detail from a deleted customer.';
    await insertDecidedAction({ tenantId: tenant.id, customerId: live.customerId, body: liveBody });
    // Simulates a post-erasure action: customer_id nulled, body left intact.
    await insertDecidedAction({ tenantId: tenant.id, customerId: null, body: erasedBody });

    const demos = await getRelevantDemonstrations({
      tenantId: tenant.id,
      actionType: ACTION_TYPE,
      limit: 10,
    });

    const got = bodies(demos);
    expect(got).toContain(liveBody);
    expect(got).not.toContain(erasedBody);
  });

  it('does not surface anonymized rows in the two-phase (same-customer) pool', async () => {
    const tenant = await createTestTenant();
    const focus = await findOrCreateCustomerByEmail(tenant.id, 'focus@customer.example');
    const other = await findOrCreateCustomerByEmail(tenant.id, 'other@customer.example');

    const focusBody = 'Confirming your 2pm appointment for the water heater.';
    const otherLiveBody = 'Your invoice for the panel upgrade is attached.';
    const erasedBody = 'ERASED: another deleted customer PII leak.';
    await insertDecidedAction({
      tenantId: tenant.id,
      customerId: focus.customerId,
      body: focusBody,
    });
    await insertDecidedAction({
      tenantId: tenant.id,
      customerId: other.customerId,
      body: otherLiveBody,
    });
    await insertDecidedAction({ tenantId: tenant.id, customerId: null, body: erasedBody });

    const demos = await getRelevantDemonstrations({
      tenantId: tenant.id,
      actionType: ACTION_TYPE,
      customerId: focus.customerId,
      limit: 10,
    });

    const got = bodies(demos);
    // Same-customer demo comes back, and a different LIVE customer's demo
    // still tops up the any-customer pool — the fix only drops NULL-customer
    // (erased) rows, it does not collapse the pool to same-customer only.
    expect(got).toContain(focusBody);
    expect(got).toContain(otherLiveBody);
    expect(got).not.toContain(erasedBody);
  });
});
