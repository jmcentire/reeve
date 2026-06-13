// Integration test for the apprentice-routed receptionist (#97).
// Drives the new function with a stub ApprenticeClient, asserts the
// resulting action is shaped identically to a Claude-tool-use draft
// so downstream consumers (review queue, outbound shipper) can't
// tell the difference.

import { afterAll, describe, expect, it } from 'vitest';
import { runReceptionistViaApprentice } from '../../../src/agents/receptionist-via-apprentice.js';
import type {
  ApprenticeClient,
  FeedbackRecord,
  FeedbackResponse,
  RunInput,
  RunResult,
  SkillName,
  SkillStatus,
  StatusReport,
} from '../../../src/apprentice/index.js';
import { tenantId as toTenantId } from '../../../src/domain/types.js';
import { listPendingActions } from '../../../src/persistence/actions.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { closePool } from '../../../src/persistence/pool.js';
import {
  createTestTenant,
  provisionSendCapabilities,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

// Stub apprentice client. Returns canned RunResults keyed by skill
// suffix (so the prefix-tolerant lookup pattern is exercised the
// same way reeve sends task names in production: tnt_xxx:skill).
class StubApprenticeClient implements ApprenticeClient {
  responses = new Map<string, RunResult>();
  calls: RunInput[] = [];
  shouldThrow: { skillSuffix: string; error: Error } | null = null;

  setResponse(skillSuffix: string, output: Readonly<Record<string, unknown>>): void {
    this.responses.set(skillSuffix, {
      task_name: skillSuffix as SkillName,
      output,
      source: 'remote',
      status: 'ok',
      request_id: `req-${skillSuffix}-${Math.random().toString(36).slice(2, 8)}`,
      duration_ms: 42,
      metadata: { model_id: 'test-model', cost_usd: 0.001, fallback_used: false },
    });
  }

  async run(input: RunInput): Promise<RunResult> {
    this.calls.push(input);
    if (this.shouldThrow && input.task_name.endsWith(this.shouldThrow.skillSuffix)) {
      throw this.shouldThrow.error;
    }
    // Match by suffix so the per-tenant prefix is irrelevant — same
    // strategy apprentice now uses in its registry lookup.
    for (const [suffix, response] of this.responses) {
      if (input.task_name === suffix || input.task_name.endsWith(`:${suffix}`)) {
        return response;
      }
    }
    throw new Error(`StubApprenticeClient: no response configured for ${input.task_name}`);
  }

  async submitFeedback(_feedback: FeedbackRecord): Promise<FeedbackResponse> {
    throw new Error('not exercised in this test');
  }

  async getStatus(): Promise<StatusReport> {
    return { tasks: [], timestamp: new Date().toISOString() };
  }

  async getSkillStatus(_skill: SkillName): Promise<SkillStatus | null> {
    return null;
  }
}

async function buildTestInput(tenantId: ReturnType<typeof toTenantId>) {
  const customer = await findOrCreateCustomerByEmail(tenantId, 'bob@example.com');
  const conversation = await createConversation(tenantId, {
    customerId: customer.customerId,
    externalThreadVendor: 'gmail',
    externalThreadId: 'thread-test-1',
  });
  return {
    tenantId,
    operatorBusinessName: 'Test Plumbing Co',
    customerId: customer.customerId,
    conversationId: conversation.id,
    correlationId: null,
    channel: 'email' as const,
    inboundFrom: 'Bob <bob@example.com>',
    inboundFromAddress: 'bob@example.com',
    inboundSubject: 'Drain clog',
    inboundBody: 'My kitchen sink is backing up. Can you come out tomorrow?',
  };
}

describe('runReceptionistViaApprentice — happy path', () => {
  it('routes to propose_email_reply and persists an email action', async () => {
    const tenant = await createTestTenant();
    await provisionSendCapabilities(tenant.id);
    const tenantId = toTenantId(tenant.id);
    const apprentice = new StubApprenticeClient();
    apprentice.setResponse('route_inbound_message', {
      tool_name: 'propose_email_reply',
      reasoning: 'inbound is an email; route to email reply',
    });
    apprentice.setResponse('send_email_reply', {
      to: 'bob@example.com',
      subject: 'Re: Drain clog',
      body: 'Hi Bob, we can come tomorrow at 10am to look at the drain.',
      reasoning: 'standard scheduling response with proposed time',
    });

    const input = await buildTestInput(tenantId);
    const result = await runReceptionistViaApprentice({ apprentice, input });

    expect(result.action.actionType).toBe('send_email_reply');
    expect(result.action.disposition).toBe('pending');
    const payload = result.action.payload as { to?: string; subject?: string; body?: string };
    expect(payload.to).toBe('bob@example.com');
    expect(payload.subject).toBe('Re: Drain clog');
    expect(payload.body).toContain('drain');
    const rationale = result.action.rationale as Readonly<Record<string, unknown>>;
    expect(rationale.source).toBe('apprentice');
    expect(rationale.route_request_id).toBeTypeOf('string');
    expect(rationale.draft_request_id).toBeTypeOf('string');

    // Confirm both apprentice calls happened in order.
    expect(apprentice.calls).toHaveLength(2);
    expect(apprentice.calls[0]?.task_name.endsWith(':route_inbound_message')).toBe(true);
    expect(apprentice.calls[1]?.task_name.endsWith(':send_email_reply')).toBe(true);

    // Both calls must carry the rich receptionist system prompt — this
    // is what closes the prompt-parity gap with the Claude tool-use
    // path. Without it, apprentice's bare YAML templates produce
    // lower-quality drafts. The same prompt string is passed to both
    // calls (constructed once per inbound).
    const routeInput = apprentice.calls[0]?.input as Record<string, unknown>;
    const draftInput = apprentice.calls[1]?.input as Record<string, unknown>;
    expect(typeof routeInput.system_prompt).toBe('string');
    expect((routeInput.system_prompt as string).length).toBeGreaterThan(500);
    expect(routeInput.system_prompt).toContain('Customer-service defaults');
    expect(routeInput.system_prompt).toContain('Voice profile');
    // Operator name substituted in.
    expect(routeInput.system_prompt).toContain(input.operatorBusinessName);
    // Same string reused across both calls.
    expect(draftInput.system_prompt).toBe(routeInput.system_prompt);

    // Action shows up in the operator's pending queue, just like a
    // Claude-tool-use draft would.
    const pending = await listPendingActions(tenantId, { customerId: input.customerId });
    expect(pending.find((a) => a.id === result.action.id)).toBeDefined();
  });

  it('routes to propose_sms_reply for an SMS channel', async () => {
    const tenant = await createTestTenant();
    const tenantId = toTenantId(tenant.id);
    const apprentice = new StubApprenticeClient();
    apprentice.setResponse('route_inbound_message', {
      tool_name: 'propose_sms_reply',
      reasoning: 'inbound is SMS; route to SMS reply',
    });
    apprentice.setResponse('send_sms_reply', {
      to: '+15551234567',
      body: 'Hi Bob, can do tomorrow 10am.',
      reasoning: 'short transactional reply',
    });

    const baseInput = await buildTestInput(tenantId);
    const input = { ...baseInput, channel: 'sms' as const, inboundFromAddress: '+15551234567' };
    const result = await runReceptionistViaApprentice({ apprentice, input });

    expect(result.action.actionType).toBe('send_sms_reply');
    const payload = result.action.payload as { to?: string; body?: string };
    expect(payload.to).toBe('+15551234567');
    expect(payload.body).toContain('Bob');
  });

  it('flags for human review when apprentice picks flag_for_human_review', async () => {
    const tenant = await createTestTenant();
    const tenantId = toTenantId(tenant.id);
    const apprentice = new StubApprenticeClient();
    apprentice.setResponse('route_inbound_message', {
      tool_name: 'flag_for_human_review',
      reasoning: 'inbound is adversarial; flag',
    });

    const input = await buildTestInput(tenantId);
    const result = await runReceptionistViaApprentice({ apprentice, input });

    expect(result.action.actionType).toBe('flag_for_human_review');
    const payload = result.action.payload as { reason?: string };
    expect(payload.reason).toBe('apprentice routed to flag_for_human_review');
    // Drafting skill should NOT have been called.
    expect(apprentice.calls).toHaveLength(1);
  });
});

describe('runReceptionistViaApprentice — failure modes', () => {
  it('flags when route call fails', async () => {
    const tenant = await createTestTenant();
    const tenantId = toTenantId(tenant.id);
    const apprentice = new StubApprenticeClient();
    apprentice.shouldThrow = {
      skillSuffix: ':route_inbound_message',
      error: new Error('apprentice timeout'),
    };

    const input = await buildTestInput(tenantId);
    const result = await runReceptionistViaApprentice({ apprentice, input });

    expect(result.action.actionType).toBe('flag_for_human_review');
    const payload = result.action.payload as { reason?: string };
    expect(payload.reason).toMatch(/route call failed.*apprentice timeout/);
  });

  it('flags when apprentice returns an unknown tool_name', async () => {
    const tenant = await createTestTenant();
    const tenantId = toTenantId(tenant.id);
    const apprentice = new StubApprenticeClient();
    apprentice.setResponse('route_inbound_message', {
      tool_name: 'something_we_dont_know',
      reasoning: 'broken response',
    });

    const input = await buildTestInput(tenantId);
    const result = await runReceptionistViaApprentice({ apprentice, input });

    expect(result.action.actionType).toBe('flag_for_human_review');
    const payload = result.action.payload as { reason?: string };
    expect(payload.reason).toMatch(/unknown tool_name/);
  });

  it('flags when draft call fails after a successful route', async () => {
    const tenant = await createTestTenant();
    const tenantId = toTenantId(tenant.id);
    const apprentice = new StubApprenticeClient();
    apprentice.setResponse('route_inbound_message', {
      tool_name: 'propose_email_reply',
      reasoning: 'route ok',
    });
    apprentice.shouldThrow = {
      skillSuffix: ':send_email_reply',
      error: new Error('draft inference failed'),
    };

    const input = await buildTestInput(tenantId);
    const result = await runReceptionistViaApprentice({ apprentice, input });

    expect(result.action.actionType).toBe('flag_for_human_review');
    const payload = result.action.payload as { reason?: string };
    expect(payload.reason).toMatch(/draft call failed.*draft inference failed/);
  });

  it('flags when the drafted body is empty', async () => {
    const tenant = await createTestTenant();
    const tenantId = toTenantId(tenant.id);
    const apprentice = new StubApprenticeClient();
    apprentice.setResponse('route_inbound_message', {
      tool_name: 'propose_email_reply',
      reasoning: 'route ok',
    });
    apprentice.setResponse('send_email_reply', {
      to: 'bob@example.com',
      subject: 'Re: Drain clog',
      body: '',
      reasoning: 'empty draft',
    });

    const input = await buildTestInput(tenantId);
    const result = await runReceptionistViaApprentice({ apprentice, input });

    expect(result.action.actionType).toBe('flag_for_human_review');
    const payload = result.action.payload as { reason?: string };
    expect(payload.reason).toMatch(/empty body/);
  });
});
