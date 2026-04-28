// Operator-facing agent: end-to-end with a stub transport and real
// Postgres. Verifies the tool-use loop (find_customer + get_timeline),
// the chat persistence side-effect, and the defensive max-turn cap.

import { afterAll, describe, expect, it } from 'vitest';
import { runOperatorTurn } from '../../../src/agents/operator.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { insertInboundEmail } from '../../../src/persistence/messages.js';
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

describe('runOperatorTurn', () => {
  it('persists the operator turn and the agents reply, even when no tools are called', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-noop@example.com',
      displayName: 'Op',
    });
    const transport = new ScriptedTransport([textResponse('Things look fine today.')]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op Plumbing',
      operatorId: op.id,
      operatorMessage: 'How are things going?',
    });
    expect(result.operatorTurn.role).toBe('operator');
    expect(result.agentTurn.role).toBe('agent');
    expect(result.agentTurn.content).toBe('Things look fine today.');
    expect(result.toolCallsMade).toBe(0);

    const persisted = await listChatTurns(tenant.id, op.id, { direction: 'asc' });
    expect(persisted.map((t) => t.role)).toEqual(['operator', 'agent']);
  });

  it('runs a tool-use loop: find_customer → get_timeline → reply', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-tools@example.com',
      displayName: 'Op',
    });
    const customer = await findOrCreateCustomerByEmail(
      tenant.id,
      'bob@cust.example',
      'Bob Customer',
    );
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-bob',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'bob-msg-1',
      externalVendor: 'google',
      subject: 'Need a plumber',
      bodyText: 'My sink is leaking',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-29T10:00:00Z'),
    });

    const transport = new ScriptedTransport([
      toolUseResponse('find_customer_by_query', { query: 'bob@cust.example' }),
      toolUseResponse('get_customer_timeline', { customerId: customer.customerId }),
      textResponse(
        'Bob emailed about a leaking sink on April 29 — no reply yet. Want me to draft one?',
      ),
    ]);

    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op Plumbing',
      operatorId: op.id,
      operatorMessage: "what's going on with bob@cust.example?",
    });

    expect(result.toolCallsMade).toBe(2);
    expect(result.agentTurn.content).toContain('Bob');
    // The agent's user-text on the final turn should include the
    // serialized timeline (so it had grounded data).
    const finalUserText = transport.calls[transport.calls.length - 1]?.userText ?? '';
    expect(finalUserText).toContain('My sink is leaking');
  });

  it('handles unknown tool names gracefully (returns an error in the tool result)', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-unk@example.com',
      displayName: 'Op',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('go_make_coffee', {}),
      textResponse("Sorry, I can't do that — sticking to lookups for now."),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      operatorId: op.id,
      operatorMessage: 'go make me coffee',
    });
    expect(result.agentTurn.content).toContain("can't do that");
    const finalUserText = transport.calls[transport.calls.length - 1]?.userText ?? '';
    expect(finalUserText).toContain('unknown tool');
  });

  it('caps the tool-use loop at MAX_TURNS so a malformed loop cant burn tokens', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-loop@example.com',
      displayName: 'Op',
    });
    // Always returns a tool use, never a plain text reply.
    const transport: AgentTransport = {
      run: async () => toolUseResponse('find_customer_by_query', { query: 'noone' }),
    };
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      operatorId: op.id,
      operatorMessage: 'loop forever?',
    });
    expect(result.agentTurn.role).toBe('agent');
    expect(result.agentTurn.content).toMatch(/couldn[’']t finish/);
  });
});
