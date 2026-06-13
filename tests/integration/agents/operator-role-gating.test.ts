// Integration test for hard role-based gating over operator-agent tool
// invocation (B2B essentials slice #1, #98). Verifies:
//
//   1. The model only RECEIVES the tools its role is allowed to call
//      (transport.calls[0].tools is the filtered set).
//   2. The dispatcher REJECTS out-of-scope tool_use calls and persists
//      a system chat turn explaining the rejection.
//
// Drives `runOperatorTurn` against real Postgres + a stub transport
// per role. The stubs script specific tool_use calls so we can exercise
// each rejection path deliberately.

import { afterAll, describe, expect, it } from 'vitest';
import { runOperatorTurn } from '../../../src/agents/operator.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import type { OperatorRole } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listChatTurns } from '../../../src/persistence/operator-chat.js';
import { createOperator } from '../../../src/persistence/operators.js';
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

class ScriptedTransport implements AgentTransport {
  calls: AgentTurnArgs[] = [];
  constructor(private readonly responses: AgentTurnResult[]) {}
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.calls.push(args);
    const next = this.responses.shift();
    if (!next) throw new Error('no scripted response left');
    return next;
  }
}

function textResponse(text: string): AgentTurnResult {
  return {
    toolUses: [],
    text,
    stopReason: 'end_turn',
    usage: { inputTokens: 50, outputTokens: 20 },
  };
}

function toolUseResponse(toolName: string, input: Record<string, unknown>): AgentTurnResult {
  return {
    toolUses: [{ toolName, input }],
    text: null,
    stopReason: 'tool_use',
    usage: { inputTokens: 50, outputTokens: 10 },
  };
}

// Tool list expected per role (mirror of EXPECTED in the unit test;
// duplicated deliberately here so the integration test is self-
// contained and a regression in one surface fails both).
const EXPECTED_PER_ROLE: Readonly<Record<OperatorRole, readonly string[]>> = {
  owner: [
    'find_customer_by_query',
    'get_customer_timeline',
    'render_customer_profile',
    'propose_tenant_policy',
    'request_data_access',
    'find_eligible_operators',
    'refresh_pricing_scrape',
  ],
  journeyman: [
    'find_customer_by_query',
    'get_customer_timeline',
    'render_customer_profile',
    'request_data_access',
    'find_eligible_operators',
  ],
  apprentice: [
    'find_customer_by_query',
    'get_customer_timeline',
    'render_customer_profile',
    'request_data_access',
    'find_eligible_operators',
  ],
  bookkeeper: ['find_eligible_operators', 'refresh_pricing_scrape', 'request_data_access'],
  read_only: ['find_eligible_operators'],
};

describe('runOperatorTurn — tool-list filtering by role', () => {
  for (const role of Object.keys(EXPECTED_PER_ROLE) as OperatorRole[]) {
    it(`role=${role} sees exactly the expected subset of tools`, async () => {
      const tenant = await createTestTenant();
      const op = await createOperator(tenant.id, {
        email: `op-${role}-tools@example.com`,
        displayName: `Op-${role}`,
        role,
      });
      const transport = new ScriptedTransport([textResponse('ack')]);
      await runOperatorTurn({
        transport,
        tenantId: tenant.id,
        tenantName: 'Test Co',
        operatorId: op.id,
        operatorRole: role,
        operatorMessage: 'hello',
      });

      expect(transport.calls).toHaveLength(1);
      const seenToolNames = transport.calls[0]?.tools.map((t) => t.name).sort() ?? [];
      expect(seenToolNames).toEqual([...EXPECTED_PER_ROLE[role]].sort());
    });
  }
});

describe('runOperatorTurn — dispatcher rejection of out-of-scope tools', () => {
  it('journeyman attempting propose_tenant_policy is hard-rejected with a system turn', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-journeyman-jailbreak@example.com',
      displayName: 'Jay',
      role: 'journeyman',
    });
    // Stub returns a propose_tenant_policy tool_use even though the
    // model would not have been given that tool. Simulates a jailbreak
    // or SDK-side leak. Defense-in-depth gate must catch it.
    const transport = new ScriptedTransport([
      toolUseResponse('propose_tenant_policy', {
        key: 'no_sundays',
        value: { enabled: true },
        summary: 'attempting from journeyman',
      }),
    ]);

    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Test Co',
      operatorId: op.id,
      operatorRole: 'journeyman',
      operatorMessage: 'try to set policy',
    });

    expect(result.agentTurn.role).toBe('agent');
    expect(result.agentTurn.content).toMatch(/not authorized/i);
    expect(result.agentTurn.content).toMatch(/journeyman/);

    const turns = await listChatTurns(tenant.id, op.id, { direction: 'asc' });
    // operator → system (rejection) → agent (apology). Three turns.
    expect(turns.map((t) => t.role)).toEqual(['operator', 'system', 'agent']);
    const systemTurn = turns.find((t) => t.role === 'system');
    expect(systemTurn?.content).toMatch(/propose_tenant_policy/);
    expect(systemTurn?.content).toMatch(/journeyman/);
  });

  it('bookkeeper attempting find_customer_by_query is hard-rejected', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-bookkeeper-jailbreak@example.com',
      displayName: 'Bea',
      role: 'bookkeeper',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('find_customer_by_query', { query: 'bob' }),
    ]);

    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Test Co',
      operatorId: op.id,
      operatorRole: 'bookkeeper',
      operatorMessage: 'pull up bob',
    });

    expect(result.agentTurn.content).toMatch(/not authorized/i);
    const turns = await listChatTurns(tenant.id, op.id, { direction: 'asc' });
    expect(turns.map((t) => t.role)).toEqual(['operator', 'system', 'agent']);
    expect(turns.find((t) => t.role === 'system')?.content).toMatch(/find_customer_by_query/);
  });

  it('owner is NOT rejected when calling propose_tenant_policy (sanity check)', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-owner-policy@example.com',
      displayName: 'Olivia',
      role: 'owner',
    });
    // Owner is permitted; the proposal flow runs end-to-end and queues
    // a real action via the hypervisor. We only verify the dispatcher
    // didn't reject — the hypervisor + persist path is covered in
    // operator.test.ts and tests/integration/persistence/actions.test.ts.
    const transport = new ScriptedTransport([
      toolUseResponse('propose_tenant_policy', {
        key: 'no_sundays',
        value: { enabled: true },
        summary: 'queue the policy',
      }),
    ]);

    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Test Co',
      operatorId: op.id,
      operatorRole: 'owner',
      operatorMessage: 'no Sunday bookings please',
    });

    // Owner went through the proposal path; the agent turn carries the
    // tool's summary, not a rejection.
    expect(result.agentTurn.content).not.toMatch(/not authorized/i);
    const turns = await listChatTurns(tenant.id, op.id, { direction: 'asc' });
    // operator → agent. No system turn for owner.
    expect(turns.map((t) => t.role)).toEqual(['operator', 'agent']);
  });
});
