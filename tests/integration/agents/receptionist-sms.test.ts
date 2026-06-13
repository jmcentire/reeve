// Receptionist SMS path. Mirrors the email-side test but with channel='sms';
// asserts the agent only sees the SMS tool and the persisted action is
// 'send_sms_reply'.

import { afterAll, describe, expect, it } from 'vitest';
import { runReceptionist } from '../../../src/agents/receptionist.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { listPendingActions } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByPhone } from '../../../src/persistence/customer-phones.js';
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
  receivedTools: AgentTurnArgs['tools'] | undefined;
  receivedUser: string | undefined;
  constructor(private readonly response: AgentTurnResult) {}
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.receivedTools = args.tools;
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

describe('runReceptionist (channel=sms)', () => {
  it('persists send_sms_reply with the SMS payload shape', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    const customer = await findOrCreateCustomerByPhone(tenant.id, '+15555550199');

    const transport = new StubTransport(
      turnWithToolUse('propose_sms_reply', {
        to: '+15555550199',
        body: 'Got it — Tuesday at 2 works for me.',
        reasoning: 'Customer asked if Tuesday at 2 worked. Confirming.',
      }),
    );

    const { action } = await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: "Mary's Plumbing",
        customerId: customer.customerId,
        conversationId: null,
        correlationId: null,
        channel: 'sms',
        inboundFrom: '+15555550199',
        inboundFromAddress: '+15555550199',
        inboundSubject: '',
        inboundBody: 'is tue at 2 ok',
      },
    });

    expect(action.actionType).toBe('send_sms_reply');
    expect(action.disposition).toBe('pending');
    expect(action.payload).toEqual({
      to: '+15555550199',
      body: 'Got it — Tuesday at 2 works for me.',
    });
  });

  it('exposes only the SMS tool to the agent on channel=sms', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByPhone(tenant.id, '+15555550199');
    const transport = new StubTransport(
      turnWithToolUse('propose_sms_reply', {
        to: '+15555550199',
        body: 'sure',
        reasoning: 'r',
      }),
    );

    await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'X',
        customerId: customer.customerId,
        conversationId: null,
        correlationId: null,
        channel: 'sms',
        inboundFrom: '+15555550199',
        inboundFromAddress: '+15555550199',
        inboundSubject: '',
        inboundBody: 'hi',
      },
    });

    const toolNames = transport.receivedTools?.map((t) => t.name) ?? [];
    expect(toolNames).toContain('propose_sms_reply');
    expect(toolNames).toContain('flag_for_human_review');
    expect(toolNames).not.toContain('propose_email_reply');
  });

  it('renders the user context with an SMS header (no Subject:)', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByPhone(tenant.id, '+15555550199');
    const transport = new StubTransport(
      turnWithToolUse('propose_sms_reply', {
        to: '+15555550199',
        body: 'sure',
        reasoning: 'r',
      }),
    );

    await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'X',
        customerId: customer.customerId,
        conversationId: null,
        correlationId: null,
        channel: 'sms',
        inboundFrom: '+15555550199',
        inboundFromAddress: '+15555550199',
        inboundSubject: '',
        inboundBody: 'is tue at 2 ok',
      },
    });

    expect(transport.receivedUser).toContain('Inbound text message (SMS)');
    expect(transport.receivedUser).toContain('From: +15555550199');
    expect(transport.receivedUser).not.toContain('Subject:');
    expect(transport.receivedUser).toContain('is tue at 2 ok');
  });

  it('flags as flag_for_human_review when the agent calls the wrong-channel tool', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByPhone(tenant.id, '+15555550199');
    const transport = new StubTransport(
      turnWithToolUse('propose_email_reply', {
        to: 'x@y.example',
        subject: 'wrong',
        body: 'wrong',
        reasoning: 'wrong',
      }),
    );

    await runReceptionist({
      transport,
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'X',
        customerId: customer.customerId,
        conversationId: null,
        correlationId: null,
        channel: 'sms',
        inboundFrom: '+15555550199',
        inboundFromAddress: '+15555550199',
        inboundSubject: '',
        inboundBody: 'hi',
      },
    });

    const pending = await listPendingActions(tenant.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.actionType).toBe('flag_for_human_review');
  });
});
