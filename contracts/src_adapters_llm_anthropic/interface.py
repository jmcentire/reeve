# === Anthropic LLM Transport Adapter (src_adapters_llm_anthropic) v1 ===
#  Dependencies: @anthropic-ai/sdk, ../../agents/runtime.js
# Anthropic SDK transport adapter for the agent runtime. Implements AgentTransport interface to route agent requests to Anthropic's Claude API. Lives in adapters/ per module-boundary rule: vendor SDKs do not live in agents/. Handles message creation, tool use extraction, and token usage tracking.

# Module invariants:
#   - DEFAULT_MODEL = 'claude-sonnet-4-6'
#   - DEFAULT_MAX_TOKENS = 1024
#   - this.client is immutable after construction
#   - this.defaultModel is immutable after construction
#   - All API requests create exactly one message with role='user'
#   - Text blocks are always joined with empty string separator
#   - Empty textParts array results in null text, not empty string

class AnthropicTransportConfig:
    """Configuration for AnthropicTransport adapter"""
    apiKey: string                           # required, Anthropic API key for authentication
    defaultModel: string = None              # optional, Default Claude model to use (falls back to claude-sonnet-4-6)
    fetchImpl: function = None               # optional, Override fetch implementation for tests that want HTTP-level interception

class AnthropicTransport:
    """Transport implementation that routes agent requests to Anthropic Claude API"""
    client: Anthropic                        # required, Anthropic SDK client instance
    defaultModel: string                     # required, Default model string resolved from config or constant

class AgentTurnArgs:
    """Input arguments for agent turn (imported from runtime)"""
    model: string = None                     # optional, Model override for this turn
    maxTokens: number = None                 # optional, Max tokens override for this turn
    systemPrompt: string = None              # optional, System prompt for the conversation
    tools: list                              # required, Available tools for this turn
    userText: string                         # required, User message text

class AgentTurnResult:
    """Result from agent turn (imported from runtime)"""
    toolUses: list                           # required, Extracted tool use blocks from response
    text: string = None                      # optional, Joined text blocks from response, null if no text blocks
    stopReason: string                       # required, Stop reason from API or 'unknown'
    usage: UsageStats                        # required, Token usage statistics

class AgentToolUse:
    """Represents a tool invocation from the model"""
    toolName: string                         # required, Name of the tool to invoke
    input: Record<string, unknown>           # required, Input parameters for the tool

class UsageStats:
    """Token usage statistics"""
    inputTokens: number                      # required, Input tokens consumed
    outputTokens: number                     # required, Output tokens generated

def constructor(
    config: AnthropicTransportConfig,
) -> AnthropicTransport:
    """
    Initializes AnthropicTransport with API credentials and optional configuration. Creates Anthropic SDK client with provided apiKey and optional fetch override. Sets default model from config or falls back to DEFAULT_MODEL constant.

    Preconditions:
      - config.apiKey must be a non-empty string

    Postconditions:
      - this.client is initialized with Anthropic SDK instance
      - this.defaultModel is set to config.defaultModel ?? 'claude-sonnet-4-6'
      - If config.fetchImpl is provided, it is passed to Anthropic client constructor

    Errors:
      - InvalidApiKey (AnthropicError): Anthropic SDK constructor throws if apiKey is invalid format

    Side effects: Creates new Anthropic SDK client instance
    Idempotent: no
    """
    ...

async def run(
    args: AgentTurnArgs,
) -> Promise<AgentTurnResult>:
    """
    Executes a single agent turn by calling Anthropic messages.create API. Transforms AgentTurnArgs to Anthropic API format, sends request, parses response content blocks (tool_use and text), and returns structured AgentTurnResult with tool uses, text, stop reason, and token usage.

    Preconditions:
      - args.userText must be provided
      - args.tools must be an array
      - Each tool in args.tools must have name, description, and inputSchema

    Postconditions:
      - Returns AgentTurnResult with toolUses array (may be empty)
      - Returns text as joined string if text blocks exist, null otherwise
      - Returns stopReason as response.stop_reason or 'unknown'
      - Returns usage with inputTokens and outputTokens from API response

    Errors:
      - AnthropicAPIError (AnthropicError): Anthropic API returns error (auth failure, rate limit, invalid request, etc.)
          status: HTTP status code
          message: API error message
      - NetworkError (Error): Network request fails (timeout, connection error)
      - ParseError (TypeError): Response content blocks have unexpected structure (missing fields)

    Side effects: Makes HTTP request to Anthropic API via client.messages.create
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['AnthropicTransportConfig', 'AnthropicTransport', 'AgentTurnArgs', 'AgentTurnResult', 'AgentToolUse', 'UsageStats', 'constructor', 'AnthropicError', 'run', 'Error']
