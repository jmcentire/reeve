// Property-based tenant-isolation invariant.
//
// Cross-tenant data leakage is the single architectural failure that ends
// reeve as a product. This test generates random sequences of operations
// across two tenants and verifies that, after the sequence, neither tenant
// sees the other's rows.
//
// The property: for any sequence of {operation, tenant} pairs across
// (customers, conversations, bookings, events), each tenant's read-back
// matches exactly the operations that targeted that tenant.

import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { createCustomer, listCustomers } from '../../../src/persistence/customers.js';
import { appendEvent } from '../../../src/persistence/events.js';
import { closePool } from '../../../src/persistence/pool.js';
import { createResource } from '../../../src/persistence/resources.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { createTestTenant, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

type TenantTag = 'A' | 'B';
type OperationKind = 'createCustomer' | 'createResource' | 'appendEvent';
interface Operation {
  readonly tenant: TenantTag;
  readonly kind: OperationKind;
  readonly nonce: number;
}

const operationArbitrary: fc.Arbitrary<Operation> = fc.record({
  tenant: fc.constantFrom<TenantTag>('A', 'B'),
  kind: fc.constantFrom<OperationKind>('createCustomer', 'createResource', 'appendEvent'),
  nonce: fc.integer({ min: 0, max: 1_000_000 }),
});

describe('tenant-isolation property', () => {
  it('no permutation of operations across two tenants leaks data', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(operationArbitrary, { minLength: 1, maxLength: 20 }),
        async (ops) => {
          const tenantA = await createTestTenant('A');
          const tenantB = await createTestTenant('B');
          const tenants = { A: tenantA, B: tenantB };

          // Track per-tenant expected counts of each operation type.
          const expected: Record<TenantTag, Record<OperationKind, number>> = {
            A: { createCustomer: 0, createResource: 0, appendEvent: 0 },
            B: { createCustomer: 0, createResource: 0, appendEvent: 0 },
          };

          for (const op of ops) {
            const tenant = tenants[op.tenant];
            if (op.kind === 'createCustomer') {
              await createCustomer(tenant.id, { displayName: `cust-${op.nonce}` });
            } else if (op.kind === 'createResource') {
              await createResource(tenant.id, `resource-${op.nonce}`);
            } else {
              await appendEvent(tenant.id, {
                eventType: 'test',
                actor: 'system',
                payload: { nonce: op.nonce },
              });
            }
            expected[op.tenant][op.kind] += 1;
          }

          // Verify per-tenant counts. Tenant A reads back only its rows;
          // tenant B reads back only its rows.
          for (const tag of ['A', 'B'] as const) {
            const tenant = tenants[tag];
            const customers = await listCustomers(tenant.id);
            expect(customers).toHaveLength(expected[tag].createCustomer);
            for (const c of customers) {
              expect(c.tenantId).toBe(tenant.id);
            }

            const resourceCount = await withTenant(tenant.id, async (client) =>
              client.query<{ count: string }>('SELECT count(*) AS count FROM resources'),
            );
            expect(Number.parseInt(resourceCount.rows[0]?.count ?? '0', 10)).toBe(
              expected[tag].createResource,
            );

            const eventCount = await withTenant(tenant.id, async (client) =>
              client.query<{ count: string }>('SELECT count(*) AS count FROM events'),
            );
            expect(Number.parseInt(eventCount.rows[0]?.count ?? '0', 10)).toBe(
              expected[tag].appendEvent,
            );
          }
        },
      ),
      { numRuns: 100, verbose: false },
    );
  }, 120_000); // 100 runs × ~20 ops × small DB roundtrip → tens of seconds
});
