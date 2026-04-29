// Agent runtime — the bridge between role code (receptionist, scheduler,
// etc.) and the LLM. Roles call `transport.run(args)` and get back a
// structured turn result containing tool calls and any free-text reply.
//
// The interface lives here; vendor-specific implementations
// (AnthropicTransport, etc.) live under src/adapters/llm/. Tests
// substitute a stub by implementing AgentTransport directly.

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
