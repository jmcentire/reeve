// Anthropic SDK transport for the agent runtime. Lives in adapters/
// per the module-boundary rule: vendor SDKs do not live in agents/.
// Agents depend on the AgentTransport interface (src/agents/runtime.ts)
// — they don't import this file directly.

import Anthropic from '@anthropic-ai/sdk';
import type {
  AgentToolUse,
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../agents/runtime.js';

export interface AnthropicTransportConfig {
  readonly apiKey: string;
  readonly defaultModel?: string;
  // Override fetch impl for tests that want HTTP-level interception.
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_MAX_TOKENS = 1024;

export class AnthropicTransport implements AgentTransport {
  private readonly client: Anthropic;
  private readonly defaultModel: string;

  constructor(config: AnthropicTransportConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey,
      ...(config.fetchImpl ? { fetch: config.fetchImpl } : {}),
    });
    this.defaultModel = config.defaultModel ?? DEFAULT_MODEL;
  }

  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    const response = await this.client.messages.create({
      model: args.model ?? this.defaultModel,
      max_tokens: args.maxTokens ?? DEFAULT_MAX_TOKENS,
      system: args.systemPrompt,
      tools: args.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      })),
      messages: [{ role: 'user', content: args.userText }],
    });

    const toolUses: AgentToolUse[] = [];
    const textParts: string[] = [];
    for (const block of response.content) {
      if (block.type === 'tool_use') {
        toolUses.push({
          toolName: block.name,
          input: block.input as Record<string, unknown>,
        });
      } else if (block.type === 'text') {
        textParts.push(block.text);
      }
    }

    return {
      toolUses,
      text: textParts.length > 0 ? textParts.join('') : null,
      stopReason: response.stop_reason ?? 'unknown',
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
    };
  }
}
