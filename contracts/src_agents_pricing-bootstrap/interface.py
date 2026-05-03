# === Pricing Bootstrap Agent (src_agents_pricing-bootstrap) v1 ===
#  Dependencies: node:fs/promises, node:url, ../adapters/web-scrape/index.js, ../domain/pricing.js, ../domain/role-catalog.js, ../domain/types.js, ../hypervisor/index.js, ../persistence/actions.js, ./runtime.js
# Agent that bootstraps a structured pricing model by scraping the operator's website and cross-referencing recent invoice line items. Proposes a pricing model (services, units, amounts, source citations) for operator review via queued action 'propose_pricing_model'. Always classified as 'sensitive' review class—never auto-ships, even in Phase 3—because pricing affects every future quote and collections decision.

# Module invariants:
#   - PROPOSE_PRICING_MODEL_TOOL always has reviewClass 'sensitive'
#   - ALLOWED_CURRENCIES contains only {USD, CAD, MXN, EUR, GBP, AUD, NZD}
#   - propose_pricing_model actions never auto-ship (always queue for review)
#   - cachedPrompt is undefined initially, then immutable after first loadPrompt call
#   - All persisted actions have proposedBy='pricing'
#   - Flag actions have confidence=0 and reviewClass='sensitive'

class InvoiceSample:
    """Invoice line samples the agent uses for cross-reference. Caller (the bootstrap orchestrator) is responsible for picking samples; this agent doesn't decide what's representative."""
    description: string                      # required, Invoice line item description
    amountCents: number                      # required, Total amount in cents
    unitPriceCents: number | null            # required, Unit price in cents if applicable
    quantity: number | null                  # required, Quantity if applicable

class PricingBootstrapInput:
    """Input parameters for the pricing bootstrap agent run"""
    tenantId: TenantId                       # required, Tenant identifier
    operatorBusinessName: string             # required, Operator's business name for prompt personalization
    websiteUrl: string                       # required, Starting URL to scrape for pricing information
    invoiceSamples: readonly InvoiceSample[] # required, Recent invoice line items for cross-reference
    correlationId: string | null             # required, Optional correlation ID for action tracking

Scraper = (args: ScrapeArgs) => Promise<ScrapeResult>

class PricingBootstrapRunArgs:
    """Arguments for runPricingBootstrap function"""
    transport: AgentTransport                # required, Transport layer for agent LLM communication
    scraper: Scraper = None                  # optional, Optional scraper override for testing
    input: PricingBootstrapInput             # required, Pricing bootstrap input parameters

class PricingBootstrapRunResult:
    """Result from pricing bootstrap agent run"""
    action: Action                           # required, Created action (propose_pricing_model or flag_for_human_review)
    decision: Decision                       # required, Hypervisor decision about the action
    scrapeResult: ScrapeResult               # required, Result from website scraping

class FlagKind(Enum):
    """Type discriminator for flagged (non-proposal) outcomes"""
    insufficient_evidence = "insufficient_evidence"
    unknown_tool = "unknown_tool"
    no_tool_call = "no_tool_call"

async def loadPrompt() -> Promise<string>:
    """
    Loads and caches the pricing-bootstrap prompt template from disk. Returns cached prompt on subsequent calls.

    Preconditions:
      - ./prompts/pricing-bootstrap.md exists relative to module

    Postconditions:
      - Returns prompt text with {{operator_name}} placeholder
      - Caches result in module-level cachedPrompt variable

    Errors:
      - file_read_error (Error): Prompt file does not exist or cannot be read

    Side effects: Reads file from filesystem on first call, Mutates module-level cachedPrompt variable
    Idempotent: no
    """
    ...

async def runPricingBootstrap(
    args: PricingBootstrapRunArgs,
) -> Promise<PricingBootstrapRunResult>:
    """
    Main entry point for pricing bootstrap agent. Scrapes website, loads prompt, invokes LLM with tools, and persists the result as an action (either a pricing proposal or a flag).

    Preconditions:
      - args.transport is configured
      - args.input.websiteUrl is a valid URL

    Postconditions:
      - Returns action persisted to database
      - Returns hypervisor decision
      - Returns scrape result

    Errors:
      - scraper_error (Error): Scraper function throws or rejects
      - prompt_load_error (Error): loadPrompt fails
      - transport_error (Error): transport.run fails
      - persist_error (Error): createAction or getCurrentPhase fails

    Side effects: Scrapes website via scraper function, Loads prompt from disk (first call), Calls LLM via transport.run, Creates action in database via createAction, Calls getCurrentPhase for tenant
    Idempotent: no
    """
    ...

def buildUserContext(
    input: PricingBootstrapInput,
    scrape: ScrapeResult,
) -> string:
    """
    Builds the user-facing context string from scrape result and invoice samples. Formats scraped pages, errors, and invoice samples into structured markdown text for the LLM.

    Postconditions:
      - Returns markdown-formatted context with website pages, scrape errors, and invoice samples

    Side effects: none
    Idempotent: no
    """
    ...

def formatCents(
    cents: number,
) -> string:
    """
    Formats an integer cents amount as a dollar string with two decimal places.

    Preconditions:
      - cents is a number

    Postconditions:
      - Returns string in format '$X.XX'

    Side effects: none
    Idempotent: no
    """
    ...

async def persistProposal(
    input: PricingBootstrapInput,
    scrape: ScrapeResult,
    toolInput: Readonly<Record<string, unknown>>,
    turn: { text: string | null; usage: { inputTokens: number; outputTokens: number } },
) -> Promise<PricingBootstrapRunResult>:
    """
    Persists a propose_pricing_model action. Parses tool input, classifies action, gets hypervisor decision, and creates action record in database.

    Preconditions:
      - toolInput contains fields matching propose_pricing_model schema

    Postconditions:
      - Action created with disposition 'rejected' if decision.kind is 'reject', else 'pending'
      - Returns action, decision, and scrapeResult

    Errors:
      - classify_error (Error): classifyAction fails
      - phase_error (Error): getCurrentPhase fails
      - create_action_error (Error): createAction fails

    Side effects: Calls classifyAction, Calls getCurrentPhase, Calls decide, Calls createAction
    Idempotent: no
    """
    ...

async def persistFlagged(
    input: PricingBootstrapInput,
    scrape: ScrapeResult,
    reason: string,
    flagKind: FlagKind,
    turn: { text: string | null; usage: { inputTokens: number; outputTokens: number } },
) -> Promise<PricingBootstrapRunResult>:
    """
    Persists a flag_for_human_review action when the agent cannot produce a pricing proposal (insufficient evidence, no tool call, or unknown tool).

    Postconditions:
      - Action created with reviewClass 'sensitive', confidence 0, disposition 'pending'
      - Returns action, decision, and scrapeResult

    Errors:
      - phase_error (Error): getCurrentPhase fails
      - create_action_error (Error): createAction fails

    Side effects: Calls getCurrentPhase, Calls decide, Calls createAction
    Idempotent: no
    """
    ...

def parseProposalFromToolInput(
    raw: Readonly<Record<string, unknown>>,
    scrape: ScrapeResult,
    invoiceSampleSize: number,
) -> PricingProposal:
    """
    Parses the LLM's tool-input payload into typed PricingProposal. Does not trust LLM shape; missing or wrong-typed fields fall back to safe defaults rather than throwing.

    Postconditions:
      - Returns valid PricingProposal
      - model_confidence clamped to [0, 1]
      - currency normalized via normalizeCurrency
      - entries filtered to valid PricingEntry objects only

    Side effects: none
    Idempotent: no
    """
    ...

def normalizeCurrency(
    raw: string | null,
) -> string:
    """
    Normalizes currency code to uppercase and validates against ALLOWED_CURRENCIES allowlist (USD, CAD, MXN, EUR, GBP, AUD, NZD). Defaults to 'USD' for null/invalid input.

    Postconditions:
      - Returns uppercase 3-letter currency code from ALLOWED_CURRENCIES
      - Returns 'USD' if raw is null or not in allowlist

    Side effects: none
    Idempotent: no
    """
    ...

def parseEntry(
    raw: unknown,
) -> PricingEntry | null:
    """
    Parses a single pricing entry from raw LLM tool output. Returns null for invalid entries (missing required fields or invalid enum values).

    Postconditions:
      - Returns PricingEntry if raw has valid service_name, unit (flat|hourly|per_unit|by_quote), and source (website|invoice_history|inferred)
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def isPricingUnit(
    s: string | null,
) -> boolean:
    """
    Type guard checking if a string is a valid PricingUnit enum value.

    Postconditions:
      - Returns true if s is 'flat', 'hourly', 'per_unit', or 'by_quote'
      - Returns false otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Safe string extractor from unknown value. Returns null if value is not a string.

    Postconditions:
      - Returns value if typeof value === 'string'
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def readInt(
    value: unknown,
) -> number | null:
    """
    Safe integer extractor from unknown value. Accepts number (if integer) or string matching /^-?\d+$/.

    Postconditions:
      - Returns integer number if value is number and Number.isInteger(value)
      - Returns parsed integer if value is string matching /^-?\d+$/
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['InvoiceSample', 'PricingBootstrapInput', 'Scraper', 'PricingBootstrapRunArgs', 'PricingBootstrapRunResult', 'FlagKind', 'loadPrompt', 'Error', 'runPricingBootstrap', 'buildUserContext', 'formatCents', 'persistProposal', 'persistFlagged', 'parseProposalFromToolInput', 'normalizeCurrency', 'parseEntry', 'isPricingUnit', 'readString', 'readInt']
