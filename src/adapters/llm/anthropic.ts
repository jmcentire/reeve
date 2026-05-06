// Anthropic SDK transport for the agent runtime. Lives in adapters/
// per the module-boundary rule: vendor SDKs do not live in agents/.
// Agents depend on the AgentTransport interface (src/agents/runtime.ts)
// — they don't import this file directly.
//
// Each call is wrapped in aegis (`withResourceBudget`) so a hung Anthropic
// API or a slow LLM cannot stall the receptionist loop indefinitely. There
// is no fallback — an LLM call has no cheaper substitute, so on budget
// exhaustion the BudgetExceededError surfaces to the caller (orchestrator)
// which routes to flag_for_human_review.

import Anthropic from '@anthropic-ai/sdk';
import type {
  AgentToolUse,
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../agents/runtime.js';
import { withResourceBudget } from '../../observability/aegis/index.js';

export interface AnthropicTransportConfig {
  readonly apiKey: string;
  readonly defaultModel?: string;
  // Override fetch impl for tests that want HTTP-level interception.
  readonly fetchImpl?: typeof fetch;
  // Per-call deadline. The Anthropic SDK respects AbortSignal; aegis sets
  // the timer and aborts on expiry. Default 60s — generous for receptionist
  // turns where 8s P99 is normal but 60s is degenerate.
  readonly timeoutMs?: number;
}

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export class AnthropicTransport implements AgentTransport {
  private readonly client: Anthropic;
  private readonly defaultModel: string;
  private readonly timeoutMs: number;

  constructor(config: AnthropicTransportConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey,
      ...(config.fetchImpl ? { fetch: config.fetchImpl } : {}),
    });
    this.defaultModel = config.defaultModel ?? DEFAULT_MODEL;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    return withResourceBudget(
      {
        budget: { timeoutMs: this.timeoutMs, signalRespecting: true },
        tags: { component: 'reeve.adapters.llm', op: 'anthropic.messages.create' },
        primaryResourceClass: 'llm',
      },
      async (signal) => {
        const response = await this.client.messages.create(
          {
            model: args.model ?? this.defaultModel,
            max_tokens: args.maxTokens ?? DEFAULT_MAX_TOKENS,
            system: args.systemPrompt,
            tools: args.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
            })),
            messages: [{ role: 'user', content: args.userText }],
          },
          { signal },
        );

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
      },
    );
  }
}
