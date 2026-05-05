// Integration tests for the business-analyst agent's tool-use
// loop. Real Postgres (so saveBusinessAnalysis lands a row); a
// scripted transport that returns canned tool calls so we can
// assert the loop's behavior end-to-end.

import { afterAll, describe, expect, it } from 'vitest';
import { runAnalystTurn } from '../../../src/agents/business-analyst.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listBusinessAnalyses } from '../../../src/persistence/business-analyses.js';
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
  readonly responses: AgentTurnResult[] = [];
  readonly seenArgs: AgentTurnArgs[] = [];
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.seenArgs.push(args);
    const next = this.responses.shift();
    if (!next) {
      return {
        toolUses: [],
        text: 'no scripted response',
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    }
    return next;
  }
}

describe('runAnalystTurn — happy path', () => {
  it('runs a single-tool loop, calls save_analysis, persists the row', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'analyst-owner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const transport = new ScriptedTransport();
    transport.responses.push({
      toolUses: [{ toolName: 'query_review_queue_depth', input: {} }],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 50, outputTokens: 10 },
    });
    transport.responses.push({
      toolUses: [
        {
          toolName: 'save_analysis',
          input: {
            answer: 'Queue is empty (0 pending actions).',
            structured_data: { total_pending: 0 },
          },
        },
      ],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    const result = await runAnalystTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Test Plumbing',
      operatorId: owner.id,
      question: 'How big is the review queue?',
    });
    expect(result.analysis.answer).toBe('Queue is empty (0 pending actions).');
    expect(result.analysis.toolsCalled).toEqual([
      'query_review_queue_depth',
      'save_analysis',
    ]);
    expect(result.analysis.structuredData).toEqual({ total_pending: 0 });
    expect(result.analysis.tokensIn).toBe(130);
    expect(result.analysis.tokensOut).toBe(30);
    expect(result.toolCallsMade).toBe(2);
    // Row landed in business_analyses and is listable.
    const list = await listBusinessAnalyses(tenant.id);
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(result.analysis.id);
  });

  it('saves the answer even when the agent never calls save_analysis (free-text fallback)', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'analyst-fallback@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const transport = new ScriptedTransport();
    transport.responses.push({
      toolUses: [],
      text: 'Three new customers this week.',
      stopReason: 'end_turn',
      usage: { inputTokens: 30, outputTokens: 8 },
    });
    const result = await runAnalystTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Test',
      operatorId: owner.id,
      question: 'How many new customers this week?',
    });
    expect(result.analysis.answer).toBe('Three new customers this week.');
    expect(result.analysis.toolsCalled).toEqual([]);
  });

  it('rejects an unknown tool call name', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'analyst-junk@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const transport = new ScriptedTransport();
    transport.responses.push({
      toolUses: [{ toolName: 'definitely_not_a_real_tool', input: {} }],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 30, outputTokens: 10 },
    });
    const result = await runAnalystTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Test',
      operatorId: owner.id,
      question: 'Try a junk tool',
    });
    expect(result.analysis.answer).toMatch(/not authorized/i);
    expect(result.analysis.toolsCalled).toEqual(['definitely_not_a_real_tool']);
  });

  it('caps the tool-use loop at MAX_TURNS so a malformed loop terminates', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'analyst-cap@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const transport = new ScriptedTransport();
    // Push 10 lookup calls — more than MAX_TURNS (6).
    for (let i = 0; i < 10; i += 1) {
      transport.responses.push({
        toolUses: [{ toolName: 'query_review_queue_depth', input: {} }],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    }
    const result = await runAnalystTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Test',
      operatorId: owner.id,
      question: 'go forever',
    });
    // The loop bailed without a save_analysis; fallback message land.
    expect(result.analysis.answer).toMatch(/(rephrasing|finish answering)/i);
    expect(result.toolCallsMade).toBeLessThanOrEqual(6);
  });
});

describe('cross-tenant isolation', () => {
  it('analyses written under tenant A are invisible under tenant B', async () => {
    const a = await createTestTenant('an-iso-a');
    const b = await createTestTenant('an-iso-b');
    const ownerA = await createOperator(a.id, {
      email: 'an-iso-a@example.com',
      displayName: 'A',
      status: 'active',
    });
    const ownerB = await createOperator(b.id, {
      email: 'an-iso-b@example.com',
      displayName: 'B',
      status: 'active',
    });
    const t = new ScriptedTransport();
    t.responses.push({
      toolUses: [
        { toolName: 'save_analysis', input: { answer: 'a-answer' } },
      ],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    await runAnalystTurn({
      transport: t,
      tenantId: a.id,
      tenantName: 'A',
      operatorId: ownerA.id,
      question: 'q',
    });
    expect((await listBusinessAnalyses(a.id)).length).toBe(1);
    // Tenant B: no rows.
    expect((await listBusinessAnalyses(b.id)).length).toBe(0);
    // Belt-and-suspenders: B's owner can also list (RLS filter).
    expect(
      (await listBusinessAnalyses(b.id, { askedByOperatorId: ownerB.id })).length,
    ).toBe(0);
  });
});
