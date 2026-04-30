// Operator chat persistence: append-only turns, scoped per (tenant,
// operator). RLS isolation verified the same way every other business
// table is.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { appendChatTurn, listChatTurns } from '../../../src/persistence/operator-chat.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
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

describe('operator chat persistence', () => {
  it('appends and lists turns oldest-first by default', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-chat@example.com',
      displayName: 'Op',
    });
    await appendChatTurn(tenant.id, {
      operatorId: op.id,
      role: 'operator',
      content: 'hi reeve',
    });
    await appendChatTurn(tenant.id, {
      operatorId: op.id,
      role: 'agent',
      content: 'hi op',
    });
    const turns = await listChatTurns(tenant.id, op.id, { direction: 'asc' });
    expect(turns).toHaveLength(2);
    expect(turns[0]?.content).toBe('hi reeve');
    expect(turns[1]?.content).toBe('hi op');
  });

  it('isolates chat turns per operator within a tenant', async () => {
    const tenant = await createTestTenant();
    const a = await createOperator(tenant.id, {
      email: 'a@example.com',
      displayName: 'A',
    });
    // Second operator on the same tenant must NOT be 'owner' — the
    // operators_one_owner_per_tenant unique index enforces single-owner.
    const b = await createOperator(tenant.id, {
      email: 'b@example.com',
      displayName: 'B',
      role: 'journeyman',
    });
    await appendChatTurn(tenant.id, { operatorId: a.id, role: 'operator', content: 'A msg' });
    await appendChatTurn(tenant.id, { operatorId: b.id, role: 'operator', content: 'B msg' });

    const aTurns = await listChatTurns(tenant.id, a.id);
    const bTurns = await listChatTurns(tenant.id, b.id);
    expect(aTurns.map((t) => t.content)).toEqual(['A msg']);
    expect(bTurns.map((t) => t.content)).toEqual(['B msg']);
  });

  it('respects RLS across tenants (chat from tenant A invisible to tenant B)', async () => {
    const tenantA = await createTestTenant('cha');
    const tenantB = await createTestTenant('chb');
    const opA = await createOperator(tenantA.id, {
      email: 'opa@example.com',
      displayName: 'A',
    });
    await appendChatTurn(tenantA.id, {
      operatorId: opA.id,
      role: 'operator',
      content: 'tenant A only',
    });
    // Tenant B can't see tenant A's chat: setting tenant context to B and
    // listing for opA's id returns nothing because RLS hides the row.
    const fromB = await listChatTurns(tenantB.id, opA.id);
    expect(fromB).toHaveLength(0);
  });

  it('preserves payload + action_id round-trip', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'opp@example.com',
      displayName: 'OpP',
    });
    const turn = await appendChatTurn(tenant.id, {
      operatorId: op.id,
      role: 'agent',
      content: 'I looked up bob@cust.example',
      payload: { toolCallsMade: 2, customerIds: ['c1', 'c2'] },
    });
    expect(turn.payload).toEqual({ toolCallsMade: 2, customerIds: ['c1', 'c2'] });

    const fetched = mustBeDefined((await listChatTurns(tenant.id, op.id))[0]);
    expect(fetched.payload).toEqual({ toolCallsMade: 2, customerIds: ['c1', 'c2'] });
  });

  it('rejects UPDATE / DELETE / TRUNCATE — append-only enforced by triggers', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'opp-imm@example.com',
      displayName: 'Op',
    });
    const turn = await appendChatTurn(tenant.id, {
      operatorId: op.id,
      role: 'operator',
      content: 'will not mutate',
    });

    const { withTenant } = await import('../../../src/persistence/tenant-context.js');

    await expect(
      withTenant(tenant.id, async (client) =>
        client.query(`UPDATE operator_chat_turns SET content = 'mutated' WHERE id = $1`, [turn.id]),
      ),
    ).rejects.toThrow(/append-only/);

    await expect(
      withTenant(tenant.id, async (client) =>
        client.query('DELETE FROM operator_chat_turns WHERE id = $1', [turn.id]),
      ),
    ).rejects.toThrow(/append-only/);

    await expect(
      withTenant(tenant.id, async (client) => client.query('TRUNCATE TABLE operator_chat_turns')),
    ).rejects.toThrow(/append-only/);
  });

  it('limit returns the most recent N turns when the thread is long', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'long@example.com',
      displayName: 'Long',
    });
    for (let i = 0; i < 8; i += 1) {
      await appendChatTurn(tenant.id, {
        operatorId: op.id,
        role: 'operator',
        content: `msg-${i}`,
      });
    }
    const recent = await listChatTurns(tenant.id, op.id, { direction: 'asc', limit: 3 });
    // Newest 3 → msg-5, msg-6, msg-7 in ascending order.
    expect(recent.map((t) => t.content)).toEqual(['msg-5', 'msg-6', 'msg-7']);
  });
});
