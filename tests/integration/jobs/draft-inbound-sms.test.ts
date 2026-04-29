// Draft cycle for inbound SMS. Mirrors draft-inbound.test.ts but on the
// SMS path. Verifies the cycle picks up undrafted SMS messages, runs
// the receptionist with channel='sms', persists send_sms_reply, and
// links the action back to the message.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { draftPendingMessages } from '../../../src/jobs/draft-inbound.js';
import { ingestInboundSms } from '../../../src/jobs/inbound-sms.js';
import { listPendingActions } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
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

function proposeSmsReply(input: { to: string; body: string }): AgentTurnResult {
  return {
    toolUses: [
      {
        toolName: 'propose_sms_reply',
        input: { ...input, reasoning: 'canned sms test response' },
      },
    ],
    text: null,
    stopReason: 'tool_use',
    usage: { inputTokens: 50, outputTokens: 12 },
  };
}

describe('draftPendingMessages (sms channel)', () => {
  it('drafts a reply for an inbound SMS and links the action', async () => {
    const tenant = await createTestTenant();
    await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: {
        externalId: 'sms_1',
        fromNumber: '+15555550199',
        toNumber: '+15555550100',
        body: 'is tue at 2 ok',
        receivedAt: new Date(),
        raw: {},
      },
    });

    const transport = new StubTransport([
      proposeSmsReply({ to: '+15555550199', body: 'Tuesday at 2 works.' }),
    ]);

    const result = await draftPendingMessages({ transport });
    expect(result).toMatchObject({ considered: 1, drafted: 1, skipped: 0 });

    const actions = await listPendingActions(tenant.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]?.actionType).toBe('send_sms_reply');
    expect(actions[0]?.payload).toEqual({
      to: '+15555550199',
      body: 'Tuesday at 2 works.',
    });

    // The receptionist saw an SMS-shaped tool list and SMS user-context.
    const turn = transport.calls[0];
    expect(turn?.tools.map((t) => t.name)).toContain('propose_sms_reply');
    expect(turn?.userText).toContain('Inbound text message (SMS)');

    // The message has been linked to the action.
    const linked = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{ action_id: string | null }>(
        `SELECT action_id FROM messages WHERE channel = 'sms' AND direction = 'inbound'`,
      );
      return r.rows[0]?.action_id ?? null;
    });
    expect(linked).toBe(actions[0]?.id);
  });

  it('does not redraft an SMS that already has an action_id', async () => {
    const tenant = await createTestTenant();
    await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: {
        externalId: 'sms_2',
        fromNumber: '+15555550199',
        toNumber: '+15555550100',
        body: 'first',
        receivedAt: new Date(),
        raw: {},
      },
    });

    const transport = new StubTransport([proposeSmsReply({ to: '+15555550199', body: 'one' })]);

    const first = await draftPendingMessages({ transport });
    expect(first.drafted).toBe(1);

    const second = await draftPendingMessages({ transport });
    expect(second).toMatchObject({ considered: 0, drafted: 0 });
  });

  it('mixed inbound queue: drafts both an email and an SMS, picking the right tool for each', async () => {
    const tenant = await createTestTenant();

    // SMS arrives first.
    await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: {
        externalId: 'sms_mixed',
        fromNumber: '+15555550199',
        toNumber: '+15555550100',
        body: 'sms body',
        receivedAt: new Date(Date.now() - 1000),
        raw: {},
      },
    });

    // Then an email. We use the email path's persistence directly to
    // keep the test focused on the cycle dispatch.
    const { findOrCreateCustomerByEmail } = await import(
      '../../../src/persistence/customer-emails.js'
    );
    const { createConversation } = await import('../../../src/persistence/conversations.js');
    const { insertInboundEmail } = await import('../../../src/persistence/messages.js');
    const cust = await findOrCreateCustomerByEmail(tenant.id, 'bob@cust.example');
    const conv = await createConversation(tenant.id, {
      customerId: cust.customerId,
      externalThreadVendor: 'gmail',
      externalThreadId: 'thr-1',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: cust.customerId,
      externalId: 'email_mixed',
      externalVendor: 'gmail',
      subject: 'q',
      bodyText: 'email body',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date(),
    });

    const transport = new StubTransport([
      // SMS is older, runs first (ORDER BY created_at ASC).
      proposeSmsReply({ to: '+15555550199', body: 'reply text' }),
      {
        toolUses: [
          {
            toolName: 'propose_email_reply',
            input: {
              to: 'bob@cust.example',
              subject: 'Re: q',
              body: 'reply email',
              reasoning: 'r',
            },
          },
        ],
        text: null,
        stopReason: 'tool_use',
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);

    const result = await draftPendingMessages({ transport });
    expect(result).toMatchObject({ considered: 2, drafted: 2 });

    const actions = await listPendingActions(tenant.id);
    const types = actions.map((a) => a.actionType).sort();
    expect(types).toEqual(['send_email_reply', 'send_sms_reply']);

    // The receptionist saw the right tool for each call.
    expect(transport.calls[0]?.tools.map((t) => t.name)).toContain('propose_sms_reply');
    expect(transport.calls[1]?.tools.map((t) => t.name)).toContain('propose_email_reply');
  });
});
