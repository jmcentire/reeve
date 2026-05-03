# === Onboarder Agent (src_agents_onboarder) v1 ===
#  Dependencies: node:fs/promises, node:url, ../domain/role-catalog, ../domain/types, ../jobs/pricing-bootstrap-from-onboarding, ../observability/logger, ../persistence/operator-chat, ../persistence/tenant-onboarding, ../persistence/tenants, ../signet/interface, ../signet/stub, ./pricing-bootstrap, ./runtime
# Walks a freshly-signed-up operator through the eight-step v0.5 self-serve onboarding flow. Unlike other agents (receptionist, operator), the onboarder mutates tenant state directly rather than queuing actions for review, because the operator is the principal during onboarding. Steps: 1) set_business_name, 2) record_services, 3) record_web_presence (triggers pricing-bootstrap), 4) record_inbox_calendar_oauth | skip_inbox_calendar, 5) provision_phone_number | record_port_in_request, 6) record_stripe_connect | skip_stripe_connect, 7) record_quickbooks | skip_quickbooks, 8) complete_onboarding (terminal). complete_onboarding fast-forwards through any still-unrecorded steps without clobbering already-completed step_data. This agent runs pre-Phase-1 and is bypassed from hypervisor review.

# Module invariants:
#   - ONBOARDER_TOOLS is a readonly array of 12 tools (set_business_name, record_services, record_web_presence, record_inbox_calendar_oauth, skip_inbox_calendar, provision_phone_number, record_port_in_request, record_stripe_connect, skip_stripe_connect, record_quickbooks, skip_quickbooks, complete_onboarding)
#   - cachedPrompt is undefined or string — caches prompt text after first load to avoid repeated disk I/O
#   - Onboarder role registered in role-catalog with id='onboarder', pre-Phase-1 constraints, tools as 'read' kind, empty actions list
#   - Step progression is sequential 1→2→3→4→5→6→7→8; tools advance currentStep by 1 (except complete_onboarding which stays at 8)
#   - Skip tools (skip_inbox_calendar, skip_stripe_connect, skip_quickbooks) record {skipped: true, reason} in stepData
#   - complete_onboarding marks unwired steps (4-7) as skipped UNLESS already completed (preserves completed step data)
#   - Step 8 is terminal: completedAt is set, transitions tenant out of onboarding
#   - E.164 format for phone numbers: +1XXXXXXXXXX (US numbers)
#   - Vertical normalization defaults to 'general_services' when empty/invalid
#   - Pricing-bootstrap has two trigger modes: enqueued (pg-boss) if pricingBootstrapEnqueue set, else inline fire-and-forget
#   - Phone provisioning has two modes: real provisioner (calls Telnyx), else concierge mode (records pending=true for manual provision)
#   - OAuth verification (steps 4, 6, 7) checks Signet for credentials before advancing; returns graceful error if missing
#   - Tool dispatch never throws for unknown tool names — returns DispatchedTool with error summary
#   - runOnboarderTurn is single-round-trip: agent either replies with text OR calls one tool whose summary becomes the reply

class PhoneProvisionerArgs:
    """Arguments for phone provisioner callback used in step 5 (provision_phone_number)."""
    tenantId: TenantId                       # required, The tenant requesting phone number provisioning
    areaCode: string | null                  # required, Optional three-digit US area code (e.g. '415'); null lets Telnyx pick from anywhere

class PhoneProvisionerResult:
    """Result from phone provisioner callback."""
    phoneNumber: string                      # required, Provisioned phone number in E.164 format (e.g. +15555550199)
    alreadyProvisioned: boolean              # required, True if the number was previously provisioned; false if newly allocated

PhoneProvisioner = primitive  # Callback type for phone provisioning. Tests pass stub; production wires real Telnyx provisioning client. 'disabled' or undefined means no provisioner configured (v0.5 concierge default).

class RunOnboarderTurnArgs:
    """Input arguments for runOnboarderTurn — a single conversational turn with the onboarding agent."""
    transport: AgentTransport                # required, LLM transport layer for agent execution
    tenantId: TenantId                       # required, Tenant undergoing onboarding
    operatorId: OperatorId                   # required, Operator (principal) completing the onboarding flow
    operatorMessage: string                  # required, The operator's message for this turn
    pricingBootstrapScraper: Scraper | 'disabled' = None # optional, Optional scraper override for step 3's pricing-bootstrap trigger. 'disabled' skips the trigger entirely (used by tests).
    pricingBootstrapEnqueue: PricingBootstrapEnqueue = None # optional, Optional pg-boss job enqueue function. When set, pricing-bootstrap runs as a background job instead of inline. Production wires this; tests stub.
    phoneProvisioner: PhoneProvisioner | 'disabled' = None # optional, Optional phone provisioner for step 5. 'disabled' or absent means concierge mode (record operator's preference for manual provision).

class RunOnboarderTurnResult:
    """Result of a single onboarder turn."""
    operatorTurn: ChatTurn                   # required, The recorded operator chat turn
    agentTurn: ChatTurn                      # required, The recorded agent chat turn (includes tool-call summary or clarifying question)
    state: TenantOnboardingState             # required, Updated onboarding state after this turn
    toolCallsMade: number                    # required, Count of tool calls made during this turn (0 or 1)

class DispatchedTool:
    """Internal result from tool dispatch — carries the summary shown to operator and updated state."""
    summary: string                          # required, The text shown to the operator (either tool's summary or error message)
    payload: Readonly<Record<string, unknown>> | null # required, Structured payload attached to the agent chat turn (e.g. onboarding_step_complete detail)
    state: TenantOnboardingState | null      # required, Updated onboarding state; null if the tool call failed validation

class DispatchContext:
    """Context passed through tool dispatch to individual tool handlers. Carries optional injection points for tests."""
    transport: AgentTransport                # required, LLM transport layer
    pricingBootstrapScraper: Scraper | 'disabled' = None # optional, Optional scraper override for pricing-bootstrap (step 3)
    pricingBootstrapEnqueue: PricingBootstrapEnqueue = None # optional, Optional pg-boss enqueue function for pricing-bootstrap job
    phoneProvisioner: PhoneProvisioner | 'disabled' = None # optional, Optional phone provisioner for step 5
    signet: SignetClient = None              # optional, Optional Signet client for OAuth credential lookups (steps 4, 6, 7). Defaults to getSignet(); tests inject stubs.

class ServiceEntry:
    """A single service offered by the operator's business, extracted in step 2."""
    name: string                             # required, Short snake_case identifier (e.g. 'drain_cleaning', 'water_heater_install')
    description: string                      # required, One-line natural-language description (e.g. 'Drain unclogging for residential customers')

def loadOnboarderPrompt() -> Promise<string>:
    """
    Loads and caches the onboarder agent's system prompt from prompts/onboarder.md. Caches result in module-level variable to avoid repeated disk I/O.

    Preconditions:
      - File prompts/onboarder.md exists and is readable

    Postconditions:
      - Returns the prompt text as a string
      - Subsequent calls return cached value

    Errors:
      - FileReadError (Error): File cannot be read or does not exist

    Side effects: Reads file from disk on first call, Caches result in module-level cachedPrompt variable
    Idempotent: no
    """
    ...

def runOnboarderTurn(
    args: RunOnboarderTurnArgs,
) -> Promise<RunOnboarderTurnResult>:
    """
    Executes a single conversational turn with the onboarder agent. Records operator message, loads onboarding state and chat history, calls LLM with tools, dispatches any tool calls, records agent response. Single round-trip: agent either replies with text (clarifying question) or calls one step-completion tool whose summary becomes the agent reply.

    Preconditions:
      - tenantId exists in database
      - operatorId is valid
      - operatorMessage is non-empty string

    Postconditions:
      - Operator turn is recorded in chat history
      - Agent turn is recorded in chat history
      - If tool called, onboarding state is updated
      - Returns updated state, both chat turns, and tool call count

    Errors:
      - DatabaseError (Error): Database operations (appendChatTurn, ensureOnboardingState, etc.) fail
      - TransportError (Error): LLM transport.run fails (network, timeout, rate limit)
      - ToolDispatchError (Error): Tool execution fails (validation, provisioning, etc.)
          note: Some tools catch errors and return graceful summary; others propagate

    Side effects: Writes operator turn to database (appendChatTurn), Reads/creates onboarding state (ensureOnboardingState), Reads chat history (listChatTurns), Calls LLM via transport.run, May dispatch tool which mutates tenant state (setTenantName, recordStepCompletion, etc.), May trigger pricing-bootstrap job (enqueue or inline), May provision phone number via Telnyx, Writes agent turn to database (appendChatTurn)
    Idempotent: no
    """
    ...

def dispatchTool(
    tenantId: TenantId,
    name: string,
    input: Readonly<Record<string, unknown>>,
    ctx: DispatchContext,
) -> Promise<DispatchedTool>:
    """
    Routes tool calls to individual handler functions by name. Returns DispatchedTool with summary, payload, and updated state. Unknown tool names return a polite error summary without throwing.

    Preconditions:
      - name is a string
      - input is an object

    Postconditions:
      - Returns DispatchedTool with summary, payload, and state
      - Unknown tool names return error summary without throwing

    Errors:
      - ToolHandlerError (Error): Individual tool handler throws (most handlers catch and return graceful error)

    Side effects: Delegates to tool-specific handler which may mutate state, call external services, etc.
    Idempotent: no
    """
    ...

def setBusinessName(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
) -> Promise<DispatchedTool>:
    """
    Step 1 tool handler. Records the operator's business name on the tenant and advances cursor to step 2. Validates that name is non-empty after trimming.

    Preconditions:
      - input.name is present

    Postconditions:
      - If name valid: tenant.name updated, step 1 completed, cursor at step 2
      - If name invalid: returns error summary, state unchanged

    Errors:
      - ValidationError (DispatchedTool): name is missing, null, or empty after trimming
          summary: I couldn't read a business name from that. What's it called?
      - DatabaseError (Error): setTenantName or recordStepCompletion fails

    Side effects: Calls setTenantName (updates tenants table), Calls recordStepCompletion (updates tenant_onboarding)
    Idempotent: no
    """
    ...

def recordServices(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
) -> Promise<DispatchedTool>:
    """
    Step 2 tool handler. Records the services list AND detected vertical under onboarding state, advances to step 3. Validates that rawText and at least one service are present.

    Preconditions:
      - input.rawText is present
      - input.services is array
      - input.vertical is present

    Postconditions:
      - If valid: step 2 completed with rawText, services, vertical in stepData, cursor at step 3
      - If invalid: returns error summary, state unchanged

    Errors:
      - ValidationError (DispatchedTool): rawText missing or services array empty
          summary: I needed both your verbatim answer and at least one structured service to record. Try walking me through the work again?
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls recordStepCompletion (updates tenant_onboarding)
    Idempotent: no
    """
    ...

def normalizeVertical(
    value: unknown,
) -> string:
    """
    Normalizes vertical label to clean snake_case string. Strips non-alphanumeric chars except underscore, lowercases, defaults to 'general_services' when empty.

    Postconditions:
      - Returns snake_case string
      - Empty/invalid input returns 'general_services'

    Side effects: none
    Idempotent: no
    """
    ...

def readVertical(
    state: TenantOnboardingState,
) -> string | null:
    """
    Extracts vertical from step_data['2'] if step 2 completed, otherwise returns null. Used to specialize prompts in steps 3+.

    Postconditions:
      - Returns vertical string if step 2 completed
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def recordWebPresence(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
    ctx: DispatchContext,
) -> Promise<DispatchedTool>:
    """
    Step 3 tool handler. Records websiteUrl (optional), currentPhone (optional), businessHours (required), advances to step 4. If websiteUrl present and scraper not disabled, triggers pricing-bootstrap (enqueued job if pricingBootstrapEnqueue set, else inline fire-and-forget).

    Preconditions:
      - input.businessHours is present and non-empty

    Postconditions:
      - If valid: step 3 completed with stepData, cursor at step 4
      - If websiteUrl present and scraper enabled: pricing-bootstrap triggered (enqueued or inline)
      - If invalid: returns error summary, state unchanged

    Errors:
      - ValidationError (DispatchedTool): businessHours missing or empty
          summary: I needed at least your business hours for step 3. What hours do you usually work?
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls recordStepCompletion, May call pricingBootstrapEnqueue (pg-boss job), May call triggerPricingBootstrap (inline scraper), Logs errors if pricing-bootstrap enqueue fails
    Idempotent: no
    """
    ...

def triggerPricingBootstrap(
    tenantId: TenantId,
    websiteUrl: string,
    ctx: DispatchContext,
) -> Promise<void>:
    """
    Inline fire-and-forget pricing-bootstrap trigger for step 3. Loads tenant, builds runArgs, calls runPricingBootstrap. Catches and logs errors without propagating (fire-and-forget).

    Preconditions:
      - websiteUrl is valid URL

    Postconditions:
      - Fires runPricingBootstrap asynchronously
      - Errors logged but not thrown

    Errors:
      - TenantNotFound (void): getTenantById returns null
          note: Silently returns without error
      - ScraperError (void): runPricingBootstrap fails (network, timeout, parse error)
          note: Logged but not thrown

    Side effects: Calls getTenantById, Calls runPricingBootstrap (scrapes website, generates pricing draft, writes to review queue), Logs errors
    Idempotent: no
    """
    ...

def recordInboxCalendarOauth(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
    ctx: DispatchContext,
) -> Promise<DispatchedTool>:
    """
    Step 4 tool handler. Verifies Google OAuth access token exists in Signet, advances to step 5 if found. Returns polite refusal if token not found (operator hasn't completed OAuth flow).

    Postconditions:
      - If token found: step 4 completed, cursor at step 5
      - If token not found: returns error summary, state unchanged

    Errors:
      - TokenNotFound (DispatchedTool): signet.get returns null (OAuth not completed)
          summary: I don't see the Gmail/Calendar connection yet. Did you finish the OAuth round-trip? If yes, give me a moment and try again — credentials sync after the redirect.
      - SignetError (Error): signet.get throws
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls signet.get for google oauth_access_token, Calls recordStepCompletion if token found
    Idempotent: no
    """
    ...

def skipInboxCalendar(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
) -> Promise<DispatchedTool>:
    """
    Step 4 skip path. Records that operator declined Gmail+Calendar, advances to step 5. No validation errors (skip is always allowed).

    Postconditions:
      - Step 4 completed with stepData {skipped: true, reason}, cursor at step 5

    Errors:
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls recordStepCompletion
    Idempotent: no
    """
    ...

def provisionPhoneNumber(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
    ctx: DispatchContext,
) -> Promise<DispatchedTool>:
    """
    Step 5 tool handler. If phoneProvisioner configured: calls it with tenantId and areaCode, records provisioned number, advances to step 6. If phoneProvisioner disabled/absent: records pending preference for manual provision (v0.5 concierge mode). Validation: areaCode must be three digits or null. Provisioning errors are surfaced to operator (not silently swallowed).

    Postconditions:
      - If provisioner disabled: step 5 completed with pending=true, cursor at step 6
      - If provisioner succeeds: step 5 completed with phoneNumber, cursor at step 6
      - If provisioner fails: returns error summary, state unchanged

    Errors:
      - ProvisioningError (DispatchedTool): phoneProvisioner throws (Telnyx error, network failure)
          summary: I tried to provision your number [in area code XXX] but Telnyx came back with: {error}. Want to try again, pick a different area code, or skip for now?
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: May call phoneProvisioner (Telnyx API), Calls recordStepCompletion, Logs provisioning failures
    Idempotent: no
    """
    ...

def readAreaCode(
    value: unknown,
) -> string | null:
    """
    Validates area code as three-digit string. Returns null for invalid input (provisioner picks from anywhere).

    Postconditions:
      - Returns three-digit string if valid
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def recordPortInRequest(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
) -> Promise<DispatchedTool>:
    """
    Step 5 alternative (port-in path). Records operator's port-in request (existing number + carrier) for founder-coordinated Telnyx port. Validates currentNumber is E.164 format. Advances to step 6.

    Preconditions:
      - input.currentNumber is present

    Postconditions:
      - If valid: step 5 completed with portIn=true, currentNumber, portStatus='pending_founder_action', cursor at step 6
      - If invalid: returns error summary, state unchanged

    Errors:
      - ValidationError (DispatchedTool): currentNumber missing or fails E.164 normalization
          summary: I couldn't read a phone number in E.164 form (looks like +15555550199). What's the number you want to port?
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls recordStepCompletion
    Idempotent: no
    """
    ...

def normalizeE164(
    value: unknown,
) -> string | null:
    """
    Normalizes phone number to E.164 format (+1XXXXXXXXXX for US). Strips non-digits, prepends +1 if 10-digit US number. Returns null when input can't be parsed.

    Postconditions:
      - Returns E.164 string (+1XXXXXXXXXX) if parseable
      - Returns null for invalid input

    Side effects: none
    Idempotent: no
    """
    ...

def recordStripeConnect(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
    ctx: DispatchContext,
) -> Promise<DispatchedTool>:
    """
    Step 6 tool handler. Verifies Stripe connected_account_id exists in Signet, advances to step 7 if found. Returns polite refusal if not found (operator hasn't completed Stripe Connect flow). Note: Stripe KYC may still be in review (1-3 days) — cursor advances anyway; tenant.stripe_pending flag gates send_quote/refund actions.

    Postconditions:
      - If connected_account_id found: step 6 completed, cursor at step 7
      - If not found: returns error summary, state unchanged

    Errors:
      - CredentialNotFound (DispatchedTool): signet.get returns null (Stripe Connect not completed)
          summary: I don't see a Stripe Connect account linked yet. Did you finish the Stripe onboarding flow? If you're stuck, want to skip and connect later?
      - SignetError (Error): signet.get throws
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls signet.get for stripe connected_account_id, Calls recordStepCompletion if found
    Idempotent: no
    """
    ...

def skipStripeConnect(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
) -> Promise<DispatchedTool>:
    """
    Step 6 skip path. Records that operator deferred Stripe Connect, advances to step 7. No validation errors (skip is always allowed).

    Postconditions:
      - Step 6 completed with stepData {skipped: true, reason}, cursor at step 7

    Errors:
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls recordStepCompletion
    Idempotent: no
    """
    ...

def recordQuickbooks(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
    ctx: DispatchContext,
) -> Promise<DispatchedTool>:
    """
    Step 7 tool handler (optional). Verifies Intuit oauth_access_token exists in Signet, advances to step 8 if found. Returns polite refusal if not found. QuickBooks is optional; skip path (skipQuickbooks) is common.

    Postconditions:
      - If oauth_access_token found: step 7 completed, cursor at step 8
      - If not found: returns error summary, state unchanged

    Errors:
      - TokenNotFound (DispatchedTool): signet.get returns null (QuickBooks OAuth not completed)
          summary: I don't see a QuickBooks connection yet. Did you finish the OAuth round-trip? If you'd rather skip QBO entirely, just say so.
      - SignetError (Error): signet.get throws
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls signet.get for intuit oauth_access_token, Calls recordStepCompletion if found
    Idempotent: no
    """
    ...

def skipQuickbooks(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
) -> Promise<DispatchedTool>:
    """
    Step 7 skip path (the common case). Records that operator doesn't use QuickBooks or wants to connect later, advances to step 8. No validation errors (skip is always allowed).

    Postconditions:
      - Step 7 completed with stepData {skipped: true, reason}, cursor at step 8

    Errors:
      - DatabaseError (Error): recordStepCompletion fails

    Side effects: Calls recordStepCompletion
    Idempotent: no
    """
    ...

def completeOnboarding(
    tenantId: TenantId,
    input: Readonly<Record<string, unknown>>,
) -> Promise<DispatchedTool>:
    """
    Step 8 tool handler (terminal). Marks unwired intermediate steps (4-7) as 'skipped' if not already completed, then stamps step 8 as complete. completedAt is set on step 8, which flips tenant out of onboarding. Does NOT clobber already-completed steps (e.g. if step 5 provisioned a phone, it stays provisioned).

    Postconditions:
      - Steps 4-7 marked as skipped if not already completed
      - Step 8 completed with phase1Active=true and optional rehearsalNotes
      - Tenant transitioned out of onboarding (completedAt set)

    Errors:
      - DatabaseError (Error): ensureOnboardingState or recordStepCompletion fails

    Side effects: Calls ensureOnboardingState, Calls recordStepCompletion for steps 4-7 (skipped), Calls recordStepCompletion for step 8 (terminal)
    Idempotent: no
    """
    ...

def normalizeWebsiteUrl(
    value: unknown,
) -> string | null:
    """
    Normalizes website URL. If operator typed bare domain (acmeplumbing.com), prepends https://. Validates with URL constructor. Returns null for invalid input (don't persist garbage).

    Postconditions:
      - Returns valid URL string if parseable
      - Returns null for invalid input

    Side effects: none
    Idempotent: no
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Type guard: returns value if string, else null. Used throughout for reading LLM tool inputs.

    Postconditions:
      - Returns value if typeof value === 'string'
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def readServices(
    value: unknown,
) -> readonly ServiceEntry[]:
    """
    Parses services array from LLM tool input. Validates each item has name and description strings. Returns empty array for invalid input.

    Postconditions:
      - Returns array of ServiceEntry with trimmed name and description
      - Returns empty array if input is not array or items are invalid

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PhoneProvisionerArgs', 'PhoneProvisionerResult', 'RunOnboarderTurnArgs', 'RunOnboarderTurnResult', 'DispatchedTool', 'DispatchContext', 'ServiceEntry', 'loadOnboarderPrompt', 'Error', 'runOnboarderTurn', 'dispatchTool', 'setBusinessName', 'recordServices', 'normalizeVertical', 'readVertical', 'recordWebPresence', 'triggerPricingBootstrap', 'void', 'recordInboxCalendarOauth', 'skipInboxCalendar', 'provisionPhoneNumber', 'readAreaCode', 'recordPortInRequest', 'normalizeE164', 'recordStripeConnect', 'skipStripeConnect', 'recordQuickbooks', 'skipQuickbooks', 'completeOnboarding', 'normalizeWebsiteUrl', 'readString', 'readServices']
