// Verifies that few-shot demonstrations supplied to the receptionist
// land in the prompt's user-context block in the right shape, in the
// right place, and only when present.
//
// Tests use a passthrough AgentTransport stub that records the
// userText its run() method receives — we never call a real LLM.

import { describe, expect, it } from 'vitest';
import { runReceptionist } from '../../src/agents/receptionist.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import type { TenantId } from '../../src/domain/types.js';
import type { Demonstration } from '../../src/persistence/demonstrations.js';

class CapturingTransport implements AgentTransport {
  capturedUserText = '';
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.capturedUserText = args.userText;
    return {
      toolUses: [{ toolName: 'flag_for_human_review', input: { reason: 'test' } }],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }
}

const TENANT = '00000000-0000-0000-0000-000000000001' as unknown as TenantId;

function makeInput(overrides: {
  demonstrations: readonly Demonstration[];
  channel?: 'email' | 'sms' | 'voice';
}) {
  return {
    tenantId: TENANT,
    operatorBusinessName: 'Bob the Plumber',
    // Set null so the receptionist DOES NOT auto-load from DB —
    // demos are pre-supplied. Auto-load tests live in the integration
    // suite where a real DB is available.
    customerId: null,
    conversationId: null,
    correlationId: null,
    channel: overrides.channel ?? ('email' as const),
    inboundFrom: 'jane@example.com',
    inboundFromAddress: 'jane@example.com',
    inboundSubject: 'when can you come?',
    inboundBody: 'Hi Bob, when can you come fix my drain?',
    demonstrations: overrides.demonstrations,
  };
}

describe('receptionist few-shot demonstrations in prompt', () => {
  it('omits the demonstrations block entirely when none are supplied', async () => {
    const transport = new CapturingTransport();
    await runReceptionist({
      transport,
      input: makeInput({ demonstrations: [] }),
    }).catch(() => undefined);
    expect(transport.capturedUserText).not.toContain(
      'How the operator has handled similar messages',
    );
  });

  it('renders a demonstrations block before the inbound when supplied', async () => {
    const demo: Demonstration = {
      draftInput: { subject: 'Re: drain', body: "Bob will be there at 2." },
      finalOutput: { subject: 'Re: drain', body: "Hey Jane—heading your way at 2pm. Bob" },
      disposition: 'edited',
      decidedAt: new Date('2026-04-01T12:00:00Z'),
    };
    const transport = new CapturingTransport();
    await runReceptionist({
      transport,
      input: makeInput({ demonstrations: [demo] }),
    }).catch(() => undefined);
    const text = transport.capturedUserText;
    expect(text).toContain('How the operator has handled similar messages');
    expect(text).toContain('Example 1 (edited)');
    expect(text).toContain('Hey Jane—heading your way at 2pm. Bob');

    // Demos appear before the inbound, not after.
    const demoIdx = text.indexOf('How the operator has handled similar messages');
    const inboundIdx = text.indexOf('## Inbound email');
    expect(demoIdx).toBeGreaterThanOrEqual(0);
    expect(inboundIdx).toBeGreaterThan(demoIdx);
  });

  it('renders multiple demonstrations in order', async () => {
    const demos: Demonstration[] = [
      {
        draftInput: { subject: 'Re: 1', body: 'First reply.' },
        finalOutput: { subject: 'Re: 1', body: 'Approved as-is.' },
        disposition: 'approved',
        decidedAt: new Date('2026-04-01T12:00:00Z'),
      },
      {
        draftInput: { subject: 'Re: 2', body: 'Edit me.' },
        finalOutput: { subject: 'Re: 2', body: 'Edited reply.' },
        disposition: 'edited',
        decidedAt: new Date('2026-04-02T12:00:00Z'),
      },
    ];
    const transport = new CapturingTransport();
    await runReceptionist({
      transport,
      input: makeInput({ demonstrations: demos }),
    }).catch(() => undefined);
    const text = transport.capturedUserText;
    expect(text).toContain('Example 1 (approved)');
    expect(text).toContain('Example 2 (edited)');
    expect(text).toContain('Approved as-is.');
    expect(text).toContain('Edited reply.');
    expect(text.indexOf('Example 1')).toBeLessThan(text.indexOf('Example 2'));
  });

  it('renders SMS demonstrations as body-only (no Subject prefix)', async () => {
    const demos: Demonstration[] = [
      {
        draftInput: { body: 'Drafted text reply.' },
        finalOutput: { body: 'On my way—Bob' },
        disposition: 'edited',
        decidedAt: new Date('2026-04-01T12:00:00Z'),
      },
    ];
    const transport = new CapturingTransport();
    await runReceptionist({
      transport,
      input: makeInput({ demonstrations: demos, channel: 'sms' }),
    }).catch(() => undefined);
    const text = transport.capturedUserText;
    expect(text).toContain('On my way—Bob');
    // SMS demos shouldn't have a "Subject:" prefix because they have
    // no subject in the payload.
    const demoBlock = text.slice(
      text.indexOf('Example 1'),
      text.indexOf('## Inbound text message (SMS)'),
    );
    expect(demoBlock).not.toContain('Subject:');
  });
});
