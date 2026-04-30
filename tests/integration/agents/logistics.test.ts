// Logistics agent: end-to-end with a stub transport. The kernel's
// hard filters short-circuit some paths (no LLM call when there are
// zero or one eligible candidates); the LLM only weighs in when
// there's a judgment call between two or more eligible candidates.

import { afterAll, describe, expect, it } from 'vitest';
import { runLogistics } from '../../../src/agents/logistics.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { type OperatorId, operatorId } from '../../../src/domain/types.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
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

function toolUseResponse(toolName: string, input: Record<string, unknown>): AgentTurnResult {
  return {
    toolUses: [{ toolName, input }],
    text: null,
    stopReason: 'tool_use',
    usage: { inputTokens: 50, outputTokens: 10 },
  };
}

const OP_A = operatorId('00000000-0000-0000-0000-000000000a01');
const OP_B = operatorId('00000000-0000-0000-0000-000000000b02');
const OP_C = operatorId('00000000-0000-0000-0000-000000000c03');

describe('runLogistics — short-circuit paths (no LLM call)', () => {
  it('flags when there are zero candidates', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: {},
      operators: [],
    });
    expect(result.kind).toBe('flagged');
    expect(transport.calls).toHaveLength(0);
  });

  it('flags when no candidates are eligible', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCertifications: ['master_plumber_OR'] },
      operators: [{ operatorId: OP_A, skillProfile: { certifications: ['journeyman_plumber'] } }],
    });
    expect(result.kind).toBe('flagged');
    expect(transport.calls).toHaveLength(0);
    if (result.kind === 'flagged') {
      expect(result.reason).toMatch(/no eligible operators/);
    }
  });

  it('assigns directly without LLM when there is exactly one eligible candidate', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCertifications: ['master_plumber_OR'] },
      operators: [
        { operatorId: OP_A, skillProfile: { certifications: ['master_plumber_OR'] } },
        { operatorId: OP_B, skillProfile: { certifications: ['journeyman_plumber'] } },
      ],
    });
    expect(transport.calls).toHaveLength(0);
    expect(result.kind).toBe('assigned');
    if (result.kind === 'assigned') {
      expect(result.operatorId).toBe(OP_A);
      expect(result.reasoning).toMatch(/Only eligible candidate/);
    }
  });
});

describe('runLogistics — LLM picks among eligible candidates', () => {
  function twoEligibleOperators() {
    return [
      { operatorId: OP_A, skillProfile: { jobCategories: ['drain'] } },
      { operatorId: OP_B, skillProfile: { jobCategories: ['drain'] } },
    ];
  }

  it('returns the agents recommended operatorId when valid', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([
      toolUseResponse('recommend_assignment', {
        operatorId: OP_B,
        reasoning: 'Op B finished a similar job for this customer last month.',
      }),
    ]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCategories: ['drain'] },
      operators: twoEligibleOperators(),
      customerNote: "I'd love to have whoever did our last drain again.",
    });
    expect(transport.calls).toHaveLength(1);
    expect(result.kind).toBe('assigned');
    if (result.kind === 'assigned') {
      expect(result.operatorId).toBe(OP_B);
      expect(result.reasoning).toMatch(/similar job/);
    }
  });

  it('flags if the agent recommends an operator that is not in the eligible list', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([
      toolUseResponse('recommend_assignment', {
        operatorId: OP_C, // not in operators[]
        reasoning: 'I picked someone not on the list.',
      }),
    ]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCategories: ['drain'] },
      operators: twoEligibleOperators(),
    });
    expect(result.kind).toBe('flagged');
    if (result.kind === 'flagged') {
      expect(result.reason).toMatch(/not in the eligible list/);
    }
  });

  it('flags when the agent calls flag_for_human_review explicitly', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([
      toolUseResponse('flag_for_human_review', {
        reason: 'Both candidates are mid-emergency-shift; route manually.',
      }),
    ]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCategories: ['drain'] },
      operators: twoEligibleOperators(),
    });
    expect(result.kind).toBe('flagged');
    if (result.kind === 'flagged') {
      expect(result.reason).toMatch(/emergency-shift/);
    }
  });

  it('flags when the agent returns no tool call', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([
      {
        toolUses: [],
        text: 'I have nothing to add.',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCategories: ['drain'] },
      operators: twoEligibleOperators(),
    });
    expect(result.kind).toBe('flagged');
    if (result.kind === 'flagged') {
      expect(result.reason).toMatch(/no tool call/);
    }
  });

  it('passes ranked candidates back even on flagged outcomes', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([
      toolUseResponse('flag_for_human_review', { reason: 'manual routing' }),
    ]);
    const result = await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCategories: ['drain'] },
      operators: twoEligibleOperators(),
    });
    expect(result.rankedCandidates).toHaveLength(2);
    expect(result.rankedCandidates.every((c) => c.eligible)).toBe(true);
  });

  it('threads operator names into the user-text context for the LLM', async () => {
    const tenant = await createTestTenant();
    const transport = new ScriptedTransport([
      toolUseResponse('recommend_assignment', {
        operatorId: OP_A,
        reasoning: 'Alice it is.',
      }),
    ]);
    const names = new Map<OperatorId, string>([
      [OP_A, 'Alice'],
      [OP_B, 'Bob'],
    ]);
    await runLogistics({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      job: { requiredCategories: ['drain'] },
      operators: twoEligibleOperators(),
      operatorNames: names,
    });
    const userText = transport.calls[0]?.userText ?? '';
    expect(userText).toContain('Alice');
    expect(userText).toContain('Bob');
  });
});
