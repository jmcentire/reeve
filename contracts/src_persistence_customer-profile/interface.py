# === Customer Profile Persistence (src_persistence_customer-profile) v1 ===
#  Dependencies: ../domain/types, ./conversation-timeline, ./tenant-context
# Customer profile projection that aggregates per-customer view for operator chat's render_customer_profile tool. Combines identity, emails, phones, message statistics, pending actions, and recent timeline. Tenant-scoped projection living alongside conversation-timeline as a peer query layer.

# Module invariants:
#   - All database queries are scoped by tenantId via withTenant for tenant isolation
#   - Customer lookup returns null if not found, rather than throwing
#   - emails and phones are always returned as arrays (empty if none found)
#   - messageCount and pendingActionCount default to 0 if no rows found
#   - Default timeline limit is 10 items when options.timelineLimit is undefined
#   - Timeline direction is always 'desc' (most recent first)

class CustomerProfile:
    """Aggregated customer profile with identity, contact methods, statistics, and recent activity"""
    customer: Customer                       # required, Core customer identity and metadata
    emails: list<string>                     # required, All known email addresses for customer, ordered by creation date ascending
    phones: list<string>                     # required, All known phone numbers in E.164 format, ordered by creation date ascending
    messageCount: number                     # required, Total count of messages associated with this customer
    firstSeenAt: Date | null                 # required, Earliest message timestamp (received_at or created_at) for this customer, null if no messages
    pendingActionCount: number               # required, Count of actions with disposition='pending' for this customer
    recentTimeline: list<TimelineItem>       # required, Recent conversation timeline items in descending order

class CustomerRow:
    """Database row shape from customers table query"""
    id: string                               # required
    tenant_id: string                        # required
    display_name: string | null              # required
    notes: string | null                     # required
    status: enum['active','archived','merged'] # required
    merged_into_id: string | null            # required
    created_at: Date                         # required
    updated_at: Date                         # required

class SummaryRow:
    """Database row shape from message summary aggregation query"""
    message_count: string                    # required, String representation of count from SQL, parsed to number
    first_seen_at: Date | null               # required, Minimum timestamp from messages, null if no messages

async def getCustomerProfile(
    tenantId: TenantId,
    customerId: CustomerId,
    options: object = {},
    options.timelineLimit: number | undefined = None,
) -> Promise<CustomerProfile | null>:
    """
    Retrieves comprehensive customer profile by aggregating data from customers, customer_emails, customer_phones, messages, and actions tables, plus recent conversation timeline. Returns null if customer not found. Tenant-scoped via withTenant to ensure data isolation.

    Preconditions:
      - tenantId must be valid TenantId
      - customerId must be valid CustomerId

    Postconditions:
      - Returns null if customer with given customerId not found in customers table
      - Returns CustomerProfile with all fields populated if customer found
      - emails list is ordered by created_at ASC from customer_emails table
      - phones list is ordered by created_at ASC from customer_phones table
      - messageCount is parsed integer from count(*) query on messages table
      - firstSeenAt is min(COALESCE(received_at, created_at)) from messages, null if no messages
      - pendingActionCount is parsed integer from count(*) where disposition='pending' on actions table
      - recentTimeline contains up to (options.timelineLimit ?? 10) items in descending order

    Errors:
      - DatabaseConnectionError (Error): withTenant fails to acquire database client
          source: tenant-context.withTenant
      - DatabaseQueryError (Error): Any of the five SQL queries (customer, emails, phones, summary, pending) fail
          queries: customers, customer_emails, customer_phones, messages, actions
      - TimelineRetrievalError (Error): getConversationTimeline throws an error
          source: conversation-timeline.getConversationTimeline
      - ParseError (Error): parseInt fails on message_count or pending_count (returns NaN)
          fields: messageCount, pendingActionCount

    Side effects: Reads from customers table via parameterized SELECT query, Reads from customer_emails table via parameterized SELECT query, Reads from customer_phones table via parameterized SELECT query, Reads from messages table via parameterized aggregate query, Reads from actions table via parameterized aggregate query, Calls getConversationTimeline(tenantId, customerId, {limit, direction: 'desc'})
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CustomerProfile', 'CustomerRow', 'SummaryRow', 'getCustomerProfile', 'Error']
