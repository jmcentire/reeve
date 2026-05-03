# === Morning Summarizer (src_agents_summarizer) v1 ===
#  Dependencies: ../domain/role-catalog, ../domain/types, ../persistence/actions, ../persistence/tenant-context, ../persistence/tenant-policies
# Pure data aggregator that builds a morning summary for operators at the start of their day. Collects metrics including pending actions count, new messages since yesterday, active customers in the last week, and active tenant policies. Renders them as plain text with no LLM involvement. Read-only across tenant data; never mutates state or proposes actions.

# Module invariants:
#   - The summarizer is read-only: never mutates customer-facing state, never proposes actions
#   - No LLM tool calls or round trips in v0 implementation
#   - Pending actions query is limited to 1000 items
#   - All database queries are scoped to a single tenant via withTenant context
#   - Message counts use COALESCE(received_at, created_at) for consistent timestamp handling
#   - Active customers count includes all message directions (inbound and outbound)
#   - New messages count only includes direction='inbound' messages

class MorningSummaryMetrics:
    """Metrics aggregated for the morning summary"""
    pendingActions: number                   # required, Count of pending action items in review queue
    newMessagesSinceYesterday: number        # required, Count of new inbound customer messages since yesterday
    activeCustomersLast7Days: number         # required, Count of distinct customers active in the last 7 days
    activePolicies: list[string]             # required, Keys of active tenant policies

class MorningSummary:
    """Complete morning summary with rendered text and underlying metrics"""
    bodyText: string                         # required, Rendered plain text summary for operator
    metrics: MorningSummaryMetrics           # required, Underlying metrics data

class BuildSummaryArgs:
    """Input arguments for building a morning summary"""
    tenantId: TenantId                       # required, Tenant identifier for scoping data queries
    tenantName: string                       # required, Display name of the tenant
    operatorDisplayName: string              # required, Display name of the operator receiving the summary
    localDate: string                        # required, Local date string for display in summary text
    newMessagesSince: Date                   # required, Cutoff timestamp for counting new messages (conventionally 24 hours before now in operator's local time)
    activeCustomersSince: Date               # required, Cutoff timestamp for counting active customers (conventionally 7 days ago)

class RenderArgs:
    """Arguments for rendering morning summary text"""
    operatorDisplayName: string              # required, Display name for personalized greeting
    tenantName: string                       # required, Tenant name for summary header
    localDate: string                        # required, Local date string for display
    metrics: MorningSummaryMetrics           # required, Metrics to render in the summary

TenantId = primitive  # Tenant identifier type (imported from domain/types)

async def buildMorningSummary(
    args: BuildSummaryArgs,
) -> MorningSummary:
    """
    Aggregates data across tenant persistence layers to build a complete morning summary. Queries pending actions, counts new messages since a cutoff, counts active customers, retrieves tenant policies, and renders the summary text.

    Preconditions:
      - args.tenantId must be a valid tenant identifier
      - args.newMessagesSince and args.activeCustomersSince must be valid Date objects

    Postconditions:
      - Returns MorningSummary with non-null bodyText and metrics
      - metrics.pendingActions equals the count of pending actions (limited to 1000)
      - metrics.newMessagesSinceYesterday equals count of inbound messages since args.newMessagesSince
      - metrics.activeCustomersLast7Days equals distinct customer count since args.activeCustomersSince
      - metrics.activePolicies contains only keys from policies where isPolicyEnabled returns true

    Errors:
      - database_error (DatabaseError): When any database query fails (invalid tenantId, connection failure, query timeout)
      - invalid_tenant (Error): When tenantId does not correspond to a valid tenant in the database

    Side effects: Reads from tenant-scoped database: actions table (pending actions), Reads from tenant-scoped database: messages table (inbound messages, active customers), Reads from tenant-scoped database: tenant policies
    Idempotent: no
    """
    ...

def renderMorningSummaryText(
    args: RenderArgs,
) -> string:
    """
    Pure function that renders morning summary metrics into a formatted plain text string. Includes personalized greeting, metric counts with proper pluralization, active policies list, and a closing message when no actions are pending.

    Postconditions:
      - Returns non-empty string with newline-separated lines
      - First line is greeting with operatorDisplayName
      - Contains tenantName and localDate in header
      - Pluralizes 'item/items', 'message/messages', 'customer/customers' correctly based on counts
      - Includes active policies line only if activePolicies array is non-empty
      - Includes 'Nothing waiting on you' message only if pendingActions === 0

    Side effects: none
    Idempotent: no
    """
    ...

async def countNewMessagesSince(
    tenantId: TenantId,
    since: Date,
) -> number:
    """
    Counts inbound customer messages received at or after a given timestamp. Queries the messages table using tenant context, filtering for direction='inbound' and received_at (or created_at fallback) >= since.

    Preconditions:
      - tenantId must be valid
      - since must be a valid Date object

    Postconditions:
      - Returns non-negative integer count
      - Returns 0 if no matching messages found or query returns no rows

    Errors:
      - database_error (DatabaseError): When SQL query fails (connection error, invalid tenant context, query timeout)
      - parse_error (Error): When count result cannot be parsed as integer (should be rare)

    Side effects: Executes SQL query on tenant-scoped messages table
    Idempotent: no
    """
    ...

async def countActiveCustomersSince(
    tenantId: TenantId,
    since: Date,
) -> number:
    """
    Counts distinct customers who have had any message activity (sent or received) at or after a given timestamp. Queries the messages table for distinct customer_id values with received_at (or created_at fallback) >= since.

    Preconditions:
      - tenantId must be valid
      - since must be a valid Date object

    Postconditions:
      - Returns non-negative integer count of distinct customers
      - Returns 0 if no matching messages found or query returns no rows

    Errors:
      - database_error (DatabaseError): When SQL query fails (connection error, invalid tenant context, query timeout)
      - parse_error (Error): When count result cannot be parsed as integer (should be rare)

    Side effects: Executes SQL query on tenant-scoped messages table
    Idempotent: no
    """
    ...

def isPolicyEnabled(
    value: Record<string, unknown>,
) -> boolean:
    """
    Determines if a policy configuration object represents an active/enabled policy. Returns true if the object has an 'enabled' property set to true, or if the object is non-empty (for policies with different shapes like business_hours).

    Postconditions:
      - Returns true if 'enabled' property exists and equals true
      - Returns true if no 'enabled' property exists but object has at least one key
      - Returns false if 'enabled' property exists but is not true
      - Returns false if object is empty (no keys)

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['MorningSummaryMetrics', 'MorningSummary', 'BuildSummaryArgs', 'RenderArgs', 'buildMorningSummary', 'DatabaseError', 'Error', 'renderMorningSummaryText', 'countNewMessagesSince', 'countActiveCustomersSince', 'isPolicyEnabled']
