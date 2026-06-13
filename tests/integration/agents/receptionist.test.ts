// Receptionist agent end-to-end with a stub transport. Real Postgres for
// the actions table; canned LLM responses so the agent's decision tree
// (propose vs. flag vs. unknown tool) is fully exercised without burning
// API budget.

import { afterAll, describe, expect, it } from 'vitest';
import { runReceptionist } from '../../../src/agents/receptionist.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { listPendingActions } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  closeAllPools,
  createTestTenant,
  provisionSendCapabilities,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

class StubTransport implements AgentTransport {
  receivedSystem: string | undefined;
  receivedUser: string | undefined;
  constructor(private readonly response: AgentTurnResult) {}
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.receivedSystem = args.systemPrompt;
    this.receivedUser = args.userText;
    return this.response;
  }
}

function turnWithToolUse(
  toolName: string,
  input: Record<string, unknown>,
  text: string | null = null,
): AgentTurnResult {
  return {
    toolUses: [{ toolName, input }],
    text,
    stopReason: 'tool_use',
    usage: { inputTokens: 100, outputTokens: 30 },
  };
}

describe('runReceptionist', () => {
  it('drafts a reply and stores it as a pending action with hypervisor decision recorded', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');

    const transport = new StubTransport(
      turnWithToolUse('propose_email_reply', {
        to: 'bob@cust.example',
        subject: 'Re: Need a plumber',
        body: 'Got it, Bob — I can swing by Tuesday at 2. Does that work?',
        reasoning: 'Customer described a leaking sink; offering a Tuesday slot.',
      }),
    );

    const { action, decision } = await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: "Mary's Plumbing",
        customerId: customer.customerId,
        conversationId: null,
        correlationId: null,
        inboundFrom: 'Bob Customer <bob@cust.example>',
        inboundFromAddress: 'bob@cust.example',
        inboundSubject: 'Need a plumber',
        inboundBody: 'My kitchen sink is leaking, can you come this week?',
      },
    });

    expect(decision.kind).toBe('queue'); // Phase 1 always queues
    expect(action.disposition).toBe('pending');
    expect(action.actionType).toBe('send_email_reply');
    expect(action.proposedBy).toBe('receptionist');
    expect(action.payload).toMatchObject({
      to: 'bob@cust.example',
      subject: 'Re: Need a plumber',
    });
    expect(action.rationale).toMatchObject({
      hypervisor_decision: 'queue',
      agent_reasoning: expect.stringContaining('leaking'),
    });
    expect(action.customerId).toBe(customer.customerId);

    // The user-text passed to the LLM should contain the inbound message.
    expect(transport.receivedUser).toContain('My kitchen sink is leaking');
    // System prompt should have the operator name interpolated in.
    expect(transport.receivedSystem).toContain("Mary's Plumbing");
  });

  it('persists a flag as a flag_for_human_review action', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(
      turnWithToolUse('flag_for_human_review', {
        reason: 'abusive language; not appropriate for an automated reply.',
      }),
    );
    const { action, decision } = await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'Sarah Salon',
        customerId: null,
        conversationId: null,
        correlationId: null,
        inboundFrom: 'rude@example.com',
        inboundFromAddress: 'rude@example.com',
        inboundSubject: 'COMPLAINT',
        inboundBody: 'You people are useless...',
      },
    });
    expect(action.actionType).toBe('flag_for_human_review');
    expect(action.disposition).toBe('pending');
    expect(decision.kind).toBe('queue');
    expect(action.payload).toMatchObject({ reason: expect.stringContaining('abusive') });
  });

  it('treats an unknown tool name as a flag (defensive)', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(
      turnWithToolUse('invent_a_capability', { something: 'bogus' }, 'I made up a tool.'),
    );
    const { action } = await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'Op',
        customerId: null,
        conversationId: null,
        correlationId: null,
        inboundFrom: 'a@b.example',
        inboundFromAddress: 'a@b.example',
        inboundSubject: 'hi',
        inboundBody: 'hello',
      },
    });
    expect(action.actionType).toBe('flag_for_human_review');
    expect(action.payload).toMatchObject({
      reason: expect.stringContaining('invent_a_capability'),
    });
  });

  it('treats a no-tool-call response as a flag (defensive)', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport({
      toolUses: [],
      text: 'Sorry, I refuse to help.',
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 8 },
    });
    const { action } = await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'Op',
        customerId: null,
        conversationId: null,
        correlationId: null,
        inboundFrom: 'a@b.example',
        inboundFromAddress: 'a@b.example',
        inboundSubject: 'hi',
        inboundBody: 'hello',
      },
    });
    expect(action.actionType).toBe('flag_for_human_review');
    expect(action.rationale).toMatchObject({ agent_text: 'Sorry, I refuse to help.' });
  });

  it('the persisted action shows up in listPendingActions for the operator', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'queue@cust.example');
    const transport = new StubTransport(
      turnWithToolUse('propose_email_reply', {
        to: 'queue@cust.example',
        subject: 'Re: hi',
        body: 'thanks for reaching out.',
        reasoning: 'simple ack.',
      }),
    );
    await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'Op',
        customerId: customer.customerId,
        conversationId: null,
        correlationId: null,
        inboundFrom: 'q <queue@cust.example>',
        inboundFromAddress: 'queue@cust.example',
        inboundSubject: 'hi',
        inboundBody: 'just saying hello',
      },
    });
    const pending = await listPendingActions(tenant.id, { customerId: customer.customerId });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.actionType).toBe('send_email_reply');
  });
});
