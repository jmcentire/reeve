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
      operatorRole: op.role,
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
      operatorRole: op.role,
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
      operatorRole: op.role,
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
      operatorRole: op.role,
      operatorMessage: 'loop forever?',
    });
    expect(result.agentTurn.role).toBe('agent');
    expect(result.agentTurn.content).toMatch(/couldn[’']t finish/);
  });

  it('render_customer_profile terminates the loop with a structured view payload', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-render@example.com',
      displayName: 'Op',
    });
    const customer = await findOrCreateCustomerByEmail(
      tenant.id,
      'bob@cust.example',
      'Bob Customer',
    );
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-render',
      externalThreadVendor: 'google',
    });
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'render-1',
      externalVendor: 'google',
      subject: 'Need a plumber',
      bodyText: 'Sink is leaking',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-29T10:00:00Z'),
    });

    // The agent calls render_customer_profile directly; this should
    // terminate the loop without any further LLM round trip.
    const transport = new ScriptedTransport([
      toolUseResponse('render_customer_profile', {
        customerId: customer.customerId,
        summary: 'Bob is asking about a leaking sink.',
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op Plumbing',
      operatorId: op.id,
      operatorRole: op.role,
      operatorMessage: "show me bob's account",
    });

    // Loop ended after one tool call; no second LLM round trip.
    expect(result.toolCallsMade).toBe(1);
    expect(transport.calls).toHaveLength(1);
    expect(result.agentTurn.content).toBe('Bob is asking about a leaking sink.');

    // The structured view payload made it onto the persisted turn.
    const view = (
      result.agentTurn.payload as { view?: { kind?: string; customerProfile?: unknown } }
    ).view;
    expect(view?.kind).toBe('customer_profile');
    expect(view?.customerProfile).toMatchObject({
      customer: { displayName: 'Bob Customer' },
      messageCount: 1,
    });
  });

  it('render_customer_profile with a missing customerId returns a polite error summary', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-render-bad@example.com',
      displayName: 'Op',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('render_customer_profile', {
        customerId: '00000000-0000-0000-0000-000000000000',
        summary: 'fail',
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      operatorId: op.id,
      operatorRole: op.role,
      operatorMessage: 'show me an unknown customer',
    });
    expect(result.agentTurn.content).toMatch(/couldn[’']t find/);
    const view = (result.agentTurn.payload as { view?: unknown }).view;
    // No view payload was attached when the lookup failed.
    expect(view).toBeUndefined();
  });

  it('propose_tenant_policy queues a set_tenant_policy action and links it to the chat turn', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-policy@example.com',
      displayName: 'Op',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('propose_tenant_policy', {
        key: 'no_sundays',
        value: { enabled: true },
        summary: 'Queued: no Sunday bookings. Approve in the review queue when ready.',
        notes: 'requested by operator on 2026-04-29',
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op Plumbing',
      operatorId: op.id,
      operatorRole: op.role,
      operatorMessage: 'stop booking Sundays',
    });

    // Loop ends after one tool call; no further LLM round trip.
    expect(transport.calls).toHaveLength(1);
    expect(result.agentTurn.content).toContain('Queued');
    // The chat turn carries the queued action id.
    expect(result.agentTurn.actionId).not.toBeNull();

    // The action exists, with the right shape and disposition='pending'.
    const { listPendingActions } = await import('../../../src/persistence/actions.js');
    const pending = await listPendingActions(tenant.id);
    const policyAction = pending.find(
      (a) => a.id === result.agentTurn.actionId && a.actionType === 'set_tenant_policy',
    );
    expect(policyAction).toBeDefined();
    expect(policyAction?.payload).toMatchObject({
      key: 'no_sundays',
      value: { enabled: true },
    });
    expect(policyAction?.proposedBy).toBe('operator-facing');
    expect(policyAction?.reviewClass).toBe('sensitive');
  });

  it('propose_tenant_policy with a missing key returns a polite error and creates no action', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op-policy-bad@example.com',
      displayName: 'Op',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('propose_tenant_policy', {
        // key omitted
        value: { enabled: true },
        summary: 'should fail',
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      operatorId: op.id,
      operatorRole: op.role,
      operatorMessage: 'change something vague',
    });
    expect(result.agentTurn.content).toMatch(/couldn[’']t queue/);
    expect(result.agentTurn.actionId).toBeNull();
  });

  it('propose_tenant_policy with an UNKNOWN key or MALFORMED value is rejected write-time and persists no action (GAP-F-013)', async () => {
    const { listPendingActions } = await import('../../../src/persistence/actions.js');

    // (1) Unknown policy key — a valid object value, but the key is not in
    // the schema registry. validatePolicyValue rejects it at the propose
    // boundary (it must NOT become a queued policy that silently does
    // nothing, nor reach the shipper).
    const tenantA = await createTestTenant();
    const opA = await createOperator(tenantA.id, {
      email: 'op-policy-unknown@example.com',
      displayName: 'Op',
    });
    const unknown = await runOperatorTurn({
      transport: new ScriptedTransport([
        toolUseResponse('propose_tenant_policy', {
          key: 'totally_made_up_key',
          value: { enabled: true },
          summary: 'should be rejected — unknown key',
        }),
      ]),
      tenantId: tenantA.id,
      tenantName: 'Op',
      operatorId: opA.id,
      operatorRole: opA.role,
      operatorMessage: 'set a made-up policy',
    });
    expect(unknown.agentTurn.content).toMatch(/couldn[’']t queue/);
    expect(unknown.agentTurn.actionId).toBeNull();
    expect(
      (await listPendingActions(tenantA.id)).some((a) => a.actionType === 'set_tenant_policy'),
    ).toBe(false);

    // (2) Malformed value for a KNOWN key — an object, but the wrong shape
    // (enabled must be a boolean). Exercises the per-key schema, not the
    // earlier missing-value guard.
    const tenantB = await createTestTenant();
    const opB = await createOperator(tenantB.id, {
      email: 'op-policy-malformed@example.com',
      displayName: 'Op',
    });
    const malformed = await runOperatorTurn({
      transport: new ScriptedTransport([
        toolUseResponse('propose_tenant_policy', {
          key: 'no_sundays',
          value: { enabled: 'yes' },
          summary: 'should be rejected — malformed value',
        }),
      ]),
      tenantId: tenantB.id,
      tenantName: 'Op',
      operatorId: opB.id,
      operatorRole: opB.role,
      operatorMessage: 'set a malformed policy',
    });
    expect(malformed.agentTurn.content).toMatch(/couldn[’']t queue/);
    expect(malformed.agentTurn.actionId).toBeNull();
    expect(
      (await listPendingActions(tenantB.id)).some((a) => a.actionType === 'set_tenant_policy'),
    ).toBe(false);
  });

  it('find_eligible_operators ranks the tenants technicians and renders the card', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner@example.com',
      displayName: 'Owner',
      status: 'active',
      skillProfile: {
        certifications: ['master_plumber_OR'],
        jobCategories: ['drain', 'water_heater'],
        dailyCapacityHours: 8,
      },
    });
    const journey = await createOperator(tenant.id, {
      email: 'journey@example.com',
      displayName: 'Journey',
      status: 'active',
      role: 'journeyman',
      skillProfile: {
        certifications: ['journeyman_plumber'],
        jobCategories: ['drain'],
        dailyCapacityHours: 8,
      },
    });
    const transport = new ScriptedTransport([
      toolUseResponse('find_eligible_operators', {
        summary: 'Here is who fits the drain job.',
        requiredCertifications: ['master_plumber_OR'],
        requiredCategories: ['drain'],
        durationHours: 2,
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op Plumbing',
      operatorId: owner.id,
      operatorRole: owner.role,
      operatorMessage: 'who should take the drain job?',
    });
    expect(result.agentTurn.content).toBe('Here is who fits the drain job.');
    const view = (result.agentTurn.payload as { view?: Record<string, unknown> }).view;
    expect(view).toBeDefined();
    expect(view?.kind).toBe('eligible_operators');
    const candidates = view?.candidates as Array<{
      operatorId: string;
      operatorName: string;
      eligible: boolean;
      reasons: readonly string[];
    }>;
    expect(candidates).toHaveLength(2);
    // Owner is eligible (has cert), journey is not (missing master cert).
    const ownerCard = candidates.find((c) => c.operatorId === owner.id);
    const journeyCard = candidates.find((c) => c.operatorId === journey.id);
    expect(ownerCard?.eligible).toBe(true);
    expect(ownerCard?.operatorName).toBe('Owner');
    expect(journeyCard?.eligible).toBe(false);
    expect(journeyCard?.reasons.join(' ')).toMatch(/missing certifications/);
    // Eligible candidates appear before ineligible.
    expect(candidates[0]?.operatorId).toBe(owner.id);
  });

  it('find_eligible_operators reports cleanly when the tenant has no active operators', async () => {
    const tenant = await createTestTenant();
    // Bootstrap operator gets archived so the only remaining row is inactive.
    const op = await createOperator(tenant.id, {
      email: 'inactive@example.com',
      displayName: 'Inactive',
      status: 'archived',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('find_eligible_operators', {
        summary: 'Looking for technicians.',
        requiredCategories: ['drain'],
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op',
      operatorId: op.id,
      operatorRole: op.role,
      operatorMessage: 'who can take this?',
    });
    expect(result.agentTurn.content).toMatch(/No active operators/);
    const view = (result.agentTurn.payload as { view?: unknown }).view;
    expect(view).toBeUndefined();
  });

  it('refuses propose_tenant_policy when the proposer is not an owner (dispatcher hard-gate)', async () => {
    const tenant = await createTestTenant();
    // Bootstrap the owner so the unique-owner-per-tenant index is satisfied.
    await createOperator(tenant.id, {
      email: 'op-owner@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const apprentice = await createOperator(tenant.id, {
      email: 'op-app@example.com',
      displayName: 'Apprentice',
      status: 'active',
      role: 'apprentice',
    });
    // Stub returns the policy tool_use even though the apprentice's
    // filtered tool list won't include it. Simulates a model jailbreak;
    // the dispatcher's defense-in-depth gate must catch it.
    const transport = new ScriptedTransport([
      toolUseResponse('propose_tenant_policy', {
        key: 'no_sundays',
        value: { enabled: true },
        summary: 'should be refused',
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Op Plumbing',
      operatorId: apprentice.id,
      operatorRole: apprentice.role,
      operatorMessage: 'stop booking Sundays',
    });
    // Hard-gate rejection: agent turn names the role and "not authorized";
    // a system turn is appended explaining which tool was rejected.
    expect(result.agentTurn.content).toMatch(/not authorized/i);
    expect(result.agentTurn.content).toMatch(/apprentice/);
    expect(result.agentTurn.actionId).toBeNull();

    const turns = await listChatTurns(tenant.id, apprentice.id, { direction: 'asc' });
    const systemTurn = turns.find((t) => t.role === 'system');
    expect(systemTurn?.content).toMatch(/propose_tenant_policy/);

    // No policy action was created.
    const { listPendingActions } = await import('../../../src/persistence/actions.js');
    const pending = await listPendingActions(tenant.id);
    expect(pending.find((a) => a.actionType === 'set_tenant_policy')).toBeUndefined();
  });

  it('refresh_pricing_scrape enqueues with the website URL from onboarding step 3', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    // Seed onboarding state with a recorded website.
    const { ensureOnboardingState, recordStepCompletion } = await import(
      '../../../src/persistence/tenant-onboarding.js'
    );
    await ensureOnboardingState(tenant.id);
    await recordStepCompletion(tenant.id, {
      step: 3,
      stepData: { websiteUrl: 'https://acme.example.com', businessHours: 'M-F 8-5' },
      nextStep: 4,
    });

    let enqueuedWith: { tenantId: string; websiteUrl: string } | null = null;
    const enqueue = async (data: {
      tenantId: string;
      websiteUrl: string;
      correlationId: string | null;
    }) => {
      enqueuedWith = { tenantId: data.tenantId, websiteUrl: data.websiteUrl };
    };

    const transport = new ScriptedTransport([
      toolUseResponse('refresh_pricing_scrape', {
        summary: 'Reading acme.example.com now — refreshed pricing will land in your queue.',
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Acme',
      operatorId: op.id,
      operatorRole: op.role,
      operatorMessage: 're-read my site',
      pricingBootstrapEnqueue: enqueue,
    });
    expect(result.agentTurn.content).toMatch(/Reading acme.example.com/);
    expect(enqueuedWith).toEqual({
      tenantId: tenant.id,
      websiteUrl: 'https://acme.example.com',
    });
  });

  it('refresh_pricing_scrape refuses politely when no website is on file', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    const { ensureOnboardingState, recordStepCompletion } = await import(
      '../../../src/persistence/tenant-onboarding.js'
    );
    await ensureOnboardingState(tenant.id);
    await recordStepCompletion(tenant.id, {
      step: 3,
      stepData: { websiteUrl: null, businessHours: 'M-F 8-5' },
      nextStep: 4,
    });
    const enqueue = async () => {
      throw new Error('should not have been called');
    };
    const transport = new ScriptedTransport([
      toolUseResponse('refresh_pricing_scrape', {
        summary: 'On it.',
      }),
    ]);
    const result = await runOperatorTurn({
      transport,
      tenantId: tenant.id,
      tenantName: 'Acme',
      operatorId: op.id,
      operatorRole: op.role,
      operatorMessage: 're-read my site',
      pricingBootstrapEnqueue: enqueue,
    });
    expect(result.agentTurn.content).toMatch(/website URL on file/);
  });
});
