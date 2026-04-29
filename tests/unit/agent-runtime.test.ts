// Unit tests for AnthropicTransport — fetch-level interception so we
// don't burn API budget on every CI run. The transport's job is to call
// /v1/messages and parse the response into the AgentTurnResult shape;
// these tests pin down that parsing.

import { describe, expect, it } from 'vitest';
import { AnthropicTransport } from '../../src/adapters/llm/anthropic.js';

function fakeAnthropicFetch(body: object): typeof fetch {
  return async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
}

describe('AnthropicTransport.run', () => {
  it('parses a tool_use block into a structured AgentToolUse', async () => {
    const transport = new AnthropicTransport({
      apiKey: 'fake',
      fetchImpl: fakeAnthropicFetch({
        id: 'msg_01',
        model: 'claude-sonnet-4-6',
        role: 'assistant',
        type: 'message',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_01',
            name: 'propose_email_reply',
            input: { to: 'bob@cust.example', subject: 'Re: hi', body: 'sure thing' },
          },
        ],
        usage: { input_tokens: 100, output_tokens: 25 },
      }),
    });

    const result = await transport.run({
      systemPrompt: 'system',
      userText: 'hi',
      tools: [
        {
          name: 'propose_email_reply',
          description: 'Draft an email reply.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });

    expect(result.toolUses).toHaveLength(1);
    expect(result.toolUses[0]?.toolName).toBe('propose_email_reply');
    expect(result.toolUses[0]?.input).toEqual({
      to: 'bob@cust.example',
      subject: 'Re: hi',
      body: 'sure thing',
    });
    expect(result.text).toBeNull();
    expect(result.stopReason).toBe('tool_use');
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 25 });
  });

  it('combines multiple text blocks into a single .text and ignores no tool_use', async () => {
    const transport = new AnthropicTransport({
      apiKey: 'fake',
      fetchImpl: fakeAnthropicFetch({
        id: 'msg_02',
        model: 'claude-sonnet-4-6',
        role: 'assistant',
        type: 'message',
        stop_reason: 'end_turn',
        content: [
          { type: 'text', text: 'Hello, ' },
          { type: 'text', text: 'world.' },
        ],
        usage: { input_tokens: 5, output_tokens: 4 },
      }),
    });

    const result = await transport.run({
      systemPrompt: 'sys',
      userText: 'hi',
      tools: [],
    });
    expect(result.text).toBe('Hello, world.');
    expect(result.toolUses).toHaveLength(0);
  });

  it('returns both text and tool_use when the response contains both', async () => {
    const transport = new AnthropicTransport({
      apiKey: 'fake',
      fetchImpl: fakeAnthropicFetch({
        id: 'msg_03',
        model: 'claude-sonnet-4-6',
        role: 'assistant',
        type: 'message',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'Drafting now.' },
          {
            type: 'tool_use',
            id: 'toolu_03',
            name: 'flag_for_human_review',
            input: { reason: 'abusive' },
          },
        ],
        usage: { input_tokens: 50, output_tokens: 12 },
      }),
    });
    const result = await transport.run({
      systemPrompt: 'sys',
      userText: 'msg',
      tools: [
        {
          name: 'flag_for_human_review',
          description: 'flag',
          inputSchema: { type: 'object' },
        },
      ],
    });
    expect(result.text).toBe('Drafting now.');
    expect(result.toolUses[0]?.toolName).toBe('flag_for_human_review');
  });
});
