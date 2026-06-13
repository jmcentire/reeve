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
  provisionSendCapabilities,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

// Content-keyed transport so a parallel test's inbound doesn't
// accidentally get answered with this test's canned response. The
// cycle handler is cross-tenant by design.
class StubTransport implements AgentTransport {
  calls: AgentTurnArgs[] = [];
  constructor(private readonly responses: ReadonlyMap<string, AgentTurnResult>) {}
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.calls.push(args);
    for (const [marker, response] of this.responses) {
      if (args.userText.includes(marker)) return response;
    }
    return {
      toolUses: [
        {
          toolName: 'flag_for_human_review',
          input: { reason: 'no canned response for this content' },
        },
      ],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1 },
    };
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
    await provisionSendCapabilities(tenant.id);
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

    const transport = new StubTransport(
      new Map([
        ['is tue at 2 ok', proposeSmsReply({ to: '+15555550199', body: 'Tuesday at 2 works.' })],
      ]),
    );

    // Cycle is cross-tenant; assert by tenant rather than global counts.
    const result = await draftPendingMessages({ transport });

    const actions = await listPendingActions(tenant.id);
    if (actions.length !== 1) {
      // Diagnostic for the kindex eaca0ccb5397 flake — when this
      // assertion fails, the cycle's own report tells us whether the
      // receptionist threw, was skipped, or wrote to the wrong tenant.
      throw new Error(
        `expected 1 action; got ${actions.length}. cycle result: ${JSON.stringify(result)}`,
      );
    }
    expect(actions).toHaveLength(1);
    expect(actions[0]?.actionType).toBe('send_sms_reply');
    expect(actions[0]?.payload).toEqual({
      to: '+15555550199',
      body: 'Tuesday at 2 works.',
    });

    // The receptionist saw an SMS-shaped tool list and SMS user-context
    // somewhere in this run.
    const ours = transport.calls.find((c) => c.userText.includes('is tue at 2 ok'));
    expect(ours?.tools.map((t) => t.name)).toContain('propose_sms_reply');
    expect(ours?.userText).toContain('Inbound text message (SMS)');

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
    await provisionSendCapabilities(tenant.id);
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

    const transport = new StubTransport(
      new Map([['first', proposeSmsReply({ to: '+15555550199', body: 'one' })]]),
    );

    // First cycle drafts our SMS; second cycle should NOT redraft it.
    await draftPendingMessages({ transport });
    const afterFirst = await listPendingActions(tenant.id);
    expect(afterFirst).toHaveLength(1);

    const transport2 = new StubTransport(
      new Map([['first', proposeSmsReply({ to: '+15555550199', body: 'should not happen' })]]),
    );
    await draftPendingMessages({ transport: transport2 });
    const afterSecond = await listPendingActions(tenant.id);
    expect(afterSecond).toHaveLength(1); // unchanged
  });

  it('mixed inbound queue: drafts both an email and an SMS, picking the right tool for each', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);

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

    const transport = new StubTransport(
      new Map<string, AgentTurnResult>([
        ['sms body', proposeSmsReply({ to: '+15555550199', body: 'reply text' })],
        [
          'email body',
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
        ],
      ]),
    );

    await draftPendingMessages({ transport });

    const actions = await listPendingActions(tenant.id);
    const types = actions.map((a) => a.actionType).sort();
    expect(types).toEqual(['send_email_reply', 'send_sms_reply']);

    // The receptionist saw the right tool for each of OUR two messages.
    const smsCall = transport.calls.find((c) => c.userText.includes('sms body'));
    const emailCall = transport.calls.find((c) => c.userText.includes('email body'));
    expect(smsCall?.tools.map((t) => t.name)).toContain('propose_sms_reply');
    expect(emailCall?.tools.map((t) => t.name)).toContain('propose_email_reply');
  });
});
