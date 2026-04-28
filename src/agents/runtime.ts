// Agent runtime — the bridge between role code (receptionist, scheduler,
// etc.) and the LLM. Roles call `transport.run(args)` and get back a
// structured turn result containing tool calls and any free-text reply.
//
// We define an `AgentTransport` interface so tests can substitute a stub
// without mocking the SDK. The default implementation, AnthropicTransport,
// wraps `@anthropic-ai/sdk`'s messages.create.

import Anthropic from '@anthropic-ai/sdk';

export interface AgentTool {
  readonly name: string;
  readonly description: string;
  // JSON Schema describing the tool's input.
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface AgentTurnArgs {
  readonly systemPrompt: string;
  readonly userText: string;
  readonly tools: readonly AgentTool[];
  readonly maxTokens?: number;
  readonly model?: string;
}

export interface AgentToolUse {
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface AgentTurnResult {
  readonly toolUses: readonly AgentToolUse[];
  readonly text: string | null;
  readonly stopReason: string;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
}

export interface AgentTransport {
  run(args: AgentTurnArgs): Promise<AgentTurnResult>;
}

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
