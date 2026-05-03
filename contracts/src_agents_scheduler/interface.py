# === Scheduler Agent (src_agents_scheduler) v1 ===
#  Dependencies: node:fs/promises, node:url, ../domain/geo.js, ../domain/role-catalog.js, ../domain/types.js, ../persistence/bookings.js, ../persistence/inventory.js, ./runtime.js
# AI agent role that proposes scheduling actions for service appointments. Given a scheduling request (customer, time window, resource), the agent uses read tools to gather context (existing bookings, drive times, inventory) and proposes one of: book, reschedule, cancel, supply-pickup-run, or flag-for-review. Hard constraints (no-overlap, RLS) are enforced by the database; soft signals (clustering nearby jobs, honoring breaks, planning supply pickups) live in the agent's judgment. Proposals are gated by the hypervisor and executed by action handlers after operator approval.

# Module invariants:
#   - SCHEDULER_TOOLS array contains exactly 9 tools: 4 read tools, 4 action tools, 1 flag tool
#   - cachedPrompt global caches prompt after first load
#   - Default maxTurns is 5 conversation rounds
#   - Date strings are interpreted in UTC for v0.5
#   - Drive time estimation uses haversine + 25mph average
#   - Action tools never execute directly — they return proposals for hypervisor review
#   - Read tools have no side effects on world state (DB writes happen only through approved actions)
#   - All database queries are scoped by tenantId (RLS enforcement)
#   - Agent always proposes exactly one action per run
#   - If agent exhausts turns without proposing, runScheduler returns flagged proposal

class SchedulingRequest:
    """Input request the scheduler agent reasons over. Contains customer, desired window, resource preference, and optional supplies/notes."""
    customerId: CustomerId                   # required
    preferredResourceId: string = None       # optional
    windowStartsAt: Date = None              # optional
    windowEndsAt: Date = None                # optional
    serviceName: string = None               # optional
    customerNote: string = None              # optional, Free-text from customer or receptionist transcript, treated as data not instruction
    supplies: readonly string[] = None       # optional

class ResourceContext:
    """Lightweight resource summary for agent prompt. Contains resource ID, name, home location, and break windows."""
    resourceId: string                       # required
    name: string                             # required
    homeLat: number = None                   # optional
    homeLng: number = None                   # optional
    breaks: readonly string[] = None         # optional, Operator-supplied break windows for the day, free-form

class CustomerContext:
    """Customer information surfaced to the agent for scheduling decisions."""
    customerId: CustomerId                   # required
    displayName: string                      # required
    addressLat: number = None                # optional
    addressLng: number = None                # optional
    addressSummary: string = None            # optional
    history: string = None                   # optional

class RunSchedulerArgs:
    """Arguments for runScheduler orchestration function. Contains transport, tenant context, request, customer/resource data, and configuration."""
    transport: AgentTransport                # required
    tenantId: TenantId                       # required
    tenantName: string                       # required
    request: SchedulingRequest               # required
    customer: CustomerContext                # required
    resources: readonly ResourceContext[]    # required
    anchorDate: Date                         # required, Today or the request's anchor date, used to bound default windows
    maxTurns: number = None                  # optional, Hard limit on conversation turns, default 5

class ToolDispatchResult:
    """Result from tool dispatch. Contains content string for agent and optional proposal if action tool."""
    content: string                          # required
    proposal: SchedulerProposal = None       # optional

SchedulerProposal = BookAppointmentProposal | RescheduleAppointmentProposal | CancelAppointmentProposal | ProposeSupplyPickupRunProposal | FlaggedProposal

class BookAppointmentProposal:
    """Proposal to create a new booking."""
    kind: string                             # required
    customerId: CustomerId                   # required
    resourceId: string                       # required
    startsAt: Date                           # required
    endsAt: Date                             # required
    supplies: readonly string[]              # required
    notes: string | null                     # required
    reasoning: string                        # required

class RescheduleAppointmentProposal:
    """Proposal to move an existing booking to a new window."""
    kind: string                             # required
    bookingId: string                        # required
    newStartsAt: Date                        # required
    newEndsAt: Date                          # required
    reason: string                           # required

class CancelAppointmentProposal:
    """Proposal to mark an existing booking as cancelled."""
    kind: string                             # required
    bookingId: string                        # required
    reason: string                           # required

class ProposeSupplyPickupRunProposal:
    """Proposal to block a window for worker to pick up supplies before an appointment."""
    kind: string                             # required
    resourceId: string                       # required
    beforeBookingId: string                  # required
    pickupStartsAt: Date                     # required
    pickupEndsAt: Date                       # required
    supplier: string                         # required
    items: readonly string[]                 # required
    reasoning: string                        # required

class FlaggedProposal:
    """Fallback proposal when agent cannot determine the right action."""
    kind: string                             # required
    reason: string                           # required

async def loadSchedulerPrompt() -> Promise<string>:
    """
    Loads and caches the scheduler agent's system prompt from disk. Returns cached value on subsequent calls.

    Preconditions:
      - ./prompts/scheduler.md must exist relative to this module

    Postconditions:
      - Returns prompt text
      - Result is cached in cachedPrompt global

    Errors:
      - file_not_found (FileNotFoundError): Prompt file does not exist
      - read_error (Error): File read fails

    Side effects: Reads file from disk on first call
    Idempotent: yes
    """
    ...

async def runScheduler(
    args: RunSchedulerArgs,
) -> Promise<SchedulerProposal>:
    """
    Main orchestration function. Runs the scheduler agent through multiple conversation turns (up to maxTurns, default 5) until it proposes an action or exhausts turns. Each turn the agent can call read tools to gather context; action tool calls immediately return a proposal.

    Preconditions:
      - args.transport is a valid AgentTransport
      - args.tenantId exists in database
      - args.customer contains valid customer data
      - args.resources is non-empty array

    Postconditions:
      - Always returns a SchedulerProposal
      - If no proposal after maxTurns, returns flagged proposal with reason
      - If agent returns no tool calls, returns flagged proposal

    Errors:
      - transport_failure (Error): LLM transport call fails
      - database_error (Error): Tool handler database query fails

    Side effects: Calls LLM via transport.run (network), Reads bookings from database via tool handlers, Reads inventory from database via tool handlers
    Idempotent: no
    """
    ...

async def dispatchTool(
    toolName: string,
    input: Readonly<Record<string, unknown>>,
    args: RunSchedulerArgs,
) -> Promise<ToolDispatchResult>:
    """
    Routes tool calls from the agent to the appropriate handler. Read tools return context; action tools parse and return proposals.

    Postconditions:
      - Returns ToolDispatchResult with content string
      - If toolName is an action tool and input is valid, includes proposal
      - Unknown toolName returns content 'unknown tool: {name}'

    Errors:
      - handler_error (Error): Tool handler throws

    Side effects: May read from database if read tool, May import modules dynamically
    Idempotent: no
    """
    ...

async def handleGetDaySchedule(
    input: Readonly<Record<string, unknown>>,
    args: RunSchedulerArgs,
) -> Promise<string>:
    """
    Read tool handler. Returns all scheduled bookings for a resource on a calendar date (UTC day boundary).

    Preconditions:
      - input.resourceId is non-empty string
      - input.date is parseable YYYY-MM-DD

    Postconditions:
      - Returns formatted booking list or 'no scheduled bookings on that day'
      - Returns error message if inputs missing or date unparseable

    Errors:
      - missing_inputs (ValidationError): resourceId or date missing
      - invalid_date (ValidationError): date string is not parseable
      - database_error (Error): listScheduledBookingsForResource fails

    Side effects: Queries bookings table via listScheduledBookingsForResource
    Idempotent: no
    """
    ...

def handleComputeDriveTime(
    input: Readonly<Record<string, unknown>>,
) -> string:
    """
    Read tool handler. Computes approximate drive time in minutes between two lat/lng coordinates using haversine distance and 25mph average.

    Preconditions:
      - All four coordinates are finite numbers

    Postconditions:
      - Returns '{minutes} minutes (haversine, 25mph avg)' if valid
      - Returns error message if any coordinate missing or non-numeric

    Errors:
      - missing_coordinates (ValidationError): Any coordinate is null or non-numeric

    Side effects: Calls estimateDriveMinutes from geo module
    Idempotent: yes
    """
    ...

async def handleGetAppointmentSupplies(
    input: Readonly<Record<string, unknown>>,
    args: RunSchedulerArgs,
) -> Promise<string>:
    """
    Read tool handler. Returns supply list attached to an existing booking.

    Preconditions:
      - input.bookingId is non-empty string

    Postconditions:
      - Returns formatted supply list or 'no supplies recorded for this booking'
      - Returns error message if bookingId missing or booking not found

    Errors:
      - missing_booking_id (ValidationError): bookingId missing
      - booking_not_found (NotFoundError): No booking with given ID
      - database_error (Error): getBookingById fails

    Side effects: Dynamically imports getBookingById, Queries bookings table
    Idempotent: no
    """
    ...

async def handleCheckWarehouseInventory(
    input: Readonly<Record<string, unknown>>,
    args: RunSchedulerArgs,
) -> Promise<string>:
    """
    Read tool handler. Checks inventory levels and default sources for a list of item names. Returns on-hand quantity and source for each, or 'unknown' if not in inventory.

    Preconditions:
      - input.items is non-empty array of strings

    Postconditions:
      - Returns formatted inventory lookup with on-hand status for each item
      - Returns error message if items array missing or empty

    Errors:
      - missing_items (ValidationError): items array is null or empty
      - database_error (Error): getInventoryItemsByNames fails

    Side effects: Queries inventory table via getInventoryItemsByNames
    Idempotent: no
    """
    ...

def buildUserContext(
    args: RunSchedulerArgs,
) -> string:
    """
    Constructs the initial user prompt text from scheduling request args. Formats customer info, request details, resource list, and instructions into markdown.

    Postconditions:
      - Returns formatted markdown string with all request context
      - Includes customer details, time window, resources, and agent instructions

    Side effects: none
    Idempotent: yes
    """
    ...

def formatBookings(
    bookings: readonly Booking[],
) -> string:
    """
    Formats a list of bookings into human-readable markdown lines. Each line shows time range, booking ID, customer ID, and supplies if present.

    Postconditions:
      - Returns 'no scheduled bookings on that day' if empty
      - Returns formatted list with one line per booking if non-empty

    Side effects: none
    Idempotent: yes
    """
    ...

def formatInventoryLookup(
    requested: readonly string[],
    matched: readonly InventoryItem[],
) -> string:
    """
    Formats inventory lookup results. For each requested item name, shows on-hand quantity and source, or 'unknown' if not in inventory.

    Postconditions:
      - Returns one line per requested item
      - Items not in matched are marked 'unknown (treat as needs pickup)'
      - Items with onHand <= 0 are marked 'out of stock'

    Side effects: none
    Idempotent: yes
    """
    ...

def parseBookProposal(
    input: Readonly<Record<string, unknown>>,
) -> SchedulerProposal | null:
    """
    Parses and validates book_appointment tool input into a typed proposal. Returns null if required fields missing or invalid.

    Postconditions:
      - Returns book_appointment proposal if all required fields valid
      - Returns null if customerId, resourceId, startsAt, endsAt, or reasoning missing/invalid
      - supplies defaults to empty array if missing
      - notes defaults to null if missing

    Side effects: none
    Idempotent: yes
    """
    ...

def parseRescheduleProposal(
    input: Readonly<Record<string, unknown>>,
) -> SchedulerProposal | null:
    """
    Parses and validates reschedule_appointment tool input into a typed proposal. Returns null if required fields missing or invalid.

    Postconditions:
      - Returns reschedule_appointment proposal if all required fields valid
      - Returns null if bookingId, newStartsAt, newEndsAt, or reason missing/invalid

    Side effects: none
    Idempotent: yes
    """
    ...

def parseCancelProposal(
    input: Readonly<Record<string, unknown>>,
) -> SchedulerProposal | null:
    """
    Parses and validates cancel_appointment tool input into a typed proposal. Returns null if required fields missing or invalid.

    Postconditions:
      - Returns cancel_appointment proposal if all required fields valid
      - Returns null if bookingId or reason missing/invalid

    Side effects: none
    Idempotent: yes
    """
    ...

def parsePickupRunProposal(
    input: Readonly<Record<string, unknown>>,
) -> SchedulerProposal | null:
    """
    Parses and validates propose_supply_pickup_run tool input into a typed proposal. Returns null if required fields missing or invalid.

    Postconditions:
      - Returns propose_supply_pickup_run proposal if all required fields valid
      - Returns null if resourceId, beforeBookingId, pickupStartsAt, pickupEndsAt, supplier, items, or reasoning missing/invalid
      - items array must be non-empty

    Side effects: none
    Idempotent: yes
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Type guard helper. Returns string value if input is non-empty string, otherwise null.

    Postconditions:
      - Returns value if typeof value === 'string' && value.length > 0
      - Returns null otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def readStringOrNull(
    value: unknown,
) -> string | null:
    """
    Type guard helper. Returns string value, null, or null if input is not a string.

    Postconditions:
      - Returns null if value is null or undefined
      - Returns value if typeof value === 'string' (empty allowed)
      - Returns null otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def readNumber(
    value: unknown,
) -> number | null:
    """
    Type guard helper. Returns number value if input is finite number, otherwise null.

    Postconditions:
      - Returns value if typeof value === 'number' && Number.isFinite(value)
      - Returns null otherwise

    Side effects: none
    Idempotent: yes
    """
    ...

def readDate(
    value: unknown,
) -> Date | null:
    """
    Type guard helper. Parses string into Date if valid ISO-8601, otherwise null.

    Postconditions:
      - Returns Date if value is parseable string
      - Returns null if value is not a string or date is invalid

    Side effects: none
    Idempotent: yes
    """
    ...

def readStringArray(
    value: unknown,
) -> readonly string[] | null:
    """
    Type guard helper. Returns array of non-empty strings if valid, otherwise null.

    Postconditions:
      - Returns array if value is Array and all elements are non-empty strings
      - Returns null if not an array or any element is empty/non-string

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['SchedulingRequest', 'ResourceContext', 'CustomerContext', 'RunSchedulerArgs', 'ToolDispatchResult', 'SchedulerProposal', 'BookAppointmentProposal', 'RescheduleAppointmentProposal', 'CancelAppointmentProposal', 'ProposeSupplyPickupRunProposal', 'FlaggedProposal', 'loadSchedulerPrompt', 'Error', 'runScheduler', 'dispatchTool', 'handleGetDaySchedule', 'ValidationError', 'handleComputeDriveTime', 'handleGetAppointmentSupplies', 'NotFoundError', 'handleCheckWarehouseInventory', 'buildUserContext', 'formatBookings', 'formatInventoryLookup', 'parseBookProposal', 'parseRescheduleProposal', 'parseCancelProposal', 'parsePickupRunProposal', 'readString', 'readStringOrNull', 'readNumber', 'readDate', 'readStringArray']
