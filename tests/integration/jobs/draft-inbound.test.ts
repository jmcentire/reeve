// Draft cycle: orchestrator integration end-to-end with a stub transport.
// Verifies the cycle picks up undrafted inbound emails, runs the
// receptionist, links the action back to the message, and excludes
// already-drafted messages from the next cycle.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { draftPendingMessages } from '../../../src/jobs/draft-inbound.js';
import { listPendingActions } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { insertInboundEmail } from '../../../src/persistence/messages.js';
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
  calls: AgentTurnArgs[] = [];
  responses: AgentTurnResult[];
  constructor(responses: AgentTurnResult[]) {
    this.responses = [...responses];
  }
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.calls.push(args);
    return (
      this.responses.shift() ?? {
        toolUses: [
          {
            toolName: 'flag_for_human_review',
            input: { reason: 'no canned response left' },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 1, outputTokens: 1 },
      }
    );
  }
}

function proposeReply(input: { to: string; subject: string; body: string }): AgentTurnResult {
  return {
    toolUses: [
      {
        toolName: 'propose_email_reply',
        input: { ...input, reasoning: 'canned test response' },
      },
    ],
    text: null,
    stopReason: 'tool_use',
    usage: { inputTokens: 50, outputTokens: 30 },
  };
}

describe('draftPendingMessages cycle', () => {
  it('drafts an undrafted inbound email and links the resulting action', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-1',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'msg-1',
      externalVendor: 'google',
      subject: 'Need a plumber',
      bodyText: 'Sink is leaking',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date(),
    });

    // The cycle is cross-tenant; other parallel tests may contribute
    // their own messages. Give the transport plenty of canned proposals
    // and assert only on what happened to our specific tenant.
    const transport = new StubTransport(
      Array.from({ length: 50 }, () =>
        proposeReply({
          to: 'bob@cust.example',
          subject: 'Re: Need a plumber',
          body: 'Tuesday at 2 works.',
        }),
      ),
    );
    const cycleResult = await draftPendingMessages({ transport });

    // Our tenant has exactly one pending action with the expected payload.
    const pending = await listPendingActions(tenant.id, { customerId: customer.customerId });
    if (pending.length !== 1) {
      // Diagnostic for kindex eaca0ccb5397 — surface the cycle's
      // own report so we know whether the receptionist threw, was
      // skipped, or wrote to the wrong tenant.
      throw new Error(
        `expected 1 pending action; got ${pending.length}. cycle result: ${JSON.stringify(cycleResult)}`,
      );
    }
    expect(pending).toHaveLength(1);
    expect(pending[0]?.actionType).toBe('send_email_reply');
    expect(pending[0]?.payload).toMatchObject({
      to: 'bob@cust.example',
      subject: 'Re: Need a plumber',
    });

    // The receptionist was called for our tenant's message specifically.
    const ourCall = transport.calls.find((c) => c.userText.includes('Sink is leaking'));
    expect(ourCall).toBeDefined();
  });

  it('does not re-draft a message that has already been drafted', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'twice@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-2',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'msg-twice',
      externalVendor: 'google',
      subject: 'hi',
      bodyText: 'hello-twice-marker',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date(),
    });

    const transport = new StubTransport(
      Array.from({ length: 100 }, () =>
        proposeReply({ to: 'twice@cust.example', subject: 'Re: hi', body: 'canned' }),
      ),
    );

    await draftPendingMessages({ transport });
    const callsAfterFirst = transport.calls.filter((c) =>
      c.userText.includes('hello-twice-marker'),
    ).length;
    expect(callsAfterFirst).toBe(1);

    await draftPendingMessages({ transport });
    const callsAfterSecond = transport.calls.filter((c) =>
      c.userText.includes('hello-twice-marker'),
    ).length;
    expect(callsAfterSecond).toBe(1); // unchanged: action_id is now set on our message

    const pending = await listPendingActions(tenant.id, { customerId: customer.customerId });
    expect(pending).toHaveLength(1);
  });

  it('skips messages with no body (nothing meaningful for the receptionist to read)', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'empty@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-empty',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'msg-empty',
      externalVendor: 'google',
      subject: 'no body',
      bodyText: null,
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date(),
    });

    // The cycle is cross-tenant; other tests may contribute messages.
    // We give the transport enough canned proposals to satisfy any of
    // those, then assert only on our specific tenant: no action created
    // for the bodyless message, and the skipped counter went up by at
    // least one.
    const transport = new StubTransport(
      Array.from({ length: 50 }, () =>
        proposeReply({ to: 'noop@example.com', subject: 'noop', body: 'noop' }),
      ),
    );
    const result = await draftPendingMessages({ transport });
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    const pending = await listPendingActions(tenant.id, { customerId: customer.customerId });
    expect(pending).toHaveLength(0);
  });

  it('captures per-message errors without halting the cycle', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'broken@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-broken',
      externalThreadVendor: 'google',
    });
    const msg = await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'msg-broken',
      externalVendor: 'google',
      subject: 'broken',
      bodyText: 'will trigger transport error',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date(),
    });

    const transport: AgentTransport = {
      run: async () => {
        throw new Error('LLM transport down');
      },
    };
    const result = await draftPendingMessages({ transport });
    const ourErr = result.errors.find((e) => e.messageId === msg?.id);
    expect(ourErr?.error).toMatch(/LLM transport down/);

    // The message stays undrafted (action_id null) so the next cycle retries.
    const pending = await listPendingActions(tenant.id, { customerId: customer.customerId });
    expect(pending).toHaveLength(0);
  });
});
