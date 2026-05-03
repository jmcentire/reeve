# === Agent Runtime Interface (src_agents_runtime) v1 ===
# Defines the interface contract between role-based agent code (receptionist, scheduler, etc.) and LLM transports. Provides type definitions for agent tools, turn arguments, tool usage, and turn results. The AgentTransport interface is implemented by vendor-specific adapters (AnthropicTransport, etc.) under src/adapters/llm/.

# Module invariants:
#   - AgentTool.name must be unique within a single AgentTurnArgs.tools array
#   - AgentToolUse.toolName must reference a tool provided in the original AgentTurnArgs.tools
#   - AgentTurnResult.usage.inputTokens and outputTokens must be non-negative integers
#   - AgentTurnResult.toolUses and AgentTurnResult.text may both be present, one present, or neither (though at least one is typical)
#   - All fields marked readonly are immutable after creation

class AgentTool:
    """Defines a tool available to the agent during a turn, including its name, description, and JSON Schema for input validation"""
    name: string                             # required, Unique identifier for the tool
    description: string                      # required, Human-readable description of what the tool does
    inputSchema: Record<string, unknown>     # required, JSON Schema describing the tool's input parameters

class AgentTurnArgs:
    """Arguments passed to the agent transport for a single conversational turn"""
    systemPrompt: string                     # required, System-level instructions defining agent behavior and context
    userText: string                         # required, User input text for this turn
    tools: AgentTool[]                       # required, Array of tools available to the agent for this turn
    maxTokens: number = None                 # optional, Optional maximum number of tokens to generate
    model: string = None                     # optional, Optional model identifier to use for this turn

class AgentToolUse:
    """Represents a single tool invocation requested by the agent"""
    toolName: string                         # required, Name of the tool being invoked
    input: Record<string, unknown>           # required, Input parameters for the tool call

class AgentTurnResult:
    """Structured result from a single agent turn, containing tool uses, text response, stop reason, and token usage"""
    toolUses: AgentToolUse[]                 # required, Array of tool calls made by the agent during this turn
    text: string | null                      # required, Free-text response from the agent, or null if no text was generated
    stopReason: string                       # required, Reason why generation stopped (e.g., 'end_turn', 'max_tokens', 'tool_use')
    usage: TokenUsage                        # required, Token usage statistics for this turn

class TokenUsage:
    """Token usage statistics for a single agent turn"""
    inputTokens: number                      # required, Number of tokens in the input (system prompt + user text + tool schemas)
    outputTokens: number                     # required, Number of tokens generated in the response

class AgentTransport:
    """Interface for vendor-specific LLM transport implementations. Implemented by adapters in src/adapters/llm/"""
    pass

async def run(
    args: AgentTurnArgs,
) -> Promise<AgentTurnResult>:
    """
    Executes a single conversational turn with the LLM, sending the system prompt, user text, and available tools, then returning structured results including tool calls and text response

    Preconditions:
      - args.systemPrompt must be a non-empty string
      - args.userText must be a string
      - args.tools must be a valid array of AgentTool objects
      - Each tool in args.tools must have name, description, and inputSchema

    Postconditions:
      - Returns AgentTurnResult with toolUses array (may be empty)
      - Returns text field as string or null
      - Returns stopReason indicating why generation stopped
      - Returns usage with positive or zero inputTokens and outputTokens

    Errors:
      - NetworkError (Error): LLM provider API is unreachable or times out
      - AuthenticationError (Error): API credentials are invalid or missing
      - RateLimitError (Error): API rate limit exceeded
      - ValidationError (Error): Input parameters are malformed or violate provider constraints
      - ModelError (Error): Specified model does not exist or is not accessible

    Side effects: Makes network call to LLM provider API, Consumes API tokens/quota
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['AgentTool', 'AgentTurnArgs', 'AgentToolUse', 'AgentTurnResult', 'TokenUsage', 'AgentTransport', 'run', 'Error']
