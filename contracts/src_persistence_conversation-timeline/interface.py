# === Conversation Timeline Projection (src_persistence_conversation-timeline) v1 ===
#  Dependencies: ../domain/types, ./conversations, ./tenant-context
# Customer-keyed conversation timeline projection that merges messages and calendar events chronologically for a given customer. Provides the unified data shape consumed by the operator-facing chat UI to display cross-channel interaction history. Performs two parallel database queries (one for messages, one for calendar events) and merges results in application code to preserve type safety.

# Module invariants:
#   - DEFAULT_LIMIT = 100 (maximum items returned when limit not specified)
#   - PREVIEW_CHARS = 200 (message body truncation length)
#   - Timeline items are always sorted by occurredAt timestamp
#   - Messages without received_at fall back to created_at for occurredAt
#   - Calendar events always use starts_at for occurredAt
#   - Both queries (messages and events) apply the same limit parameter
#   - Final result is sliced to limit after merging and sorting both sources

TimelineItem = MessageTimelineItem | CalendarEventTimelineItem

class MessageTimelineItem:
    """Timeline item representing a customer message"""
    type: str                                # required, Literal 'message'
    id: str                                  # required, Message identifier
    occurredAt: Date                         # required, When the message occurred (received_at ?? created_at)
    conversationId: ConversationId           # required, ID of the parent conversation
    direction: str                           # required, Message direction: 'inbound' or 'outbound'
    channel: str                             # required, Communication channel: 'sms', 'voice', 'email', 'web', or 'system'
    subject: str | null                      # required, Message subject (nullable)
    preview: str | null                      # required, First 200 characters of message body (nullable)

class CalendarEventTimelineItem:
    """Timeline item representing a calendar event"""
    type: str                                # required, Literal 'calendar_event'
    id: str                                  # required, Event identifier
    occurredAt: Date                         # required, When the event occurred (starts_at)
    externalVendor: str                      # required, External calendar vendor (e.g., 'google', 'outlook')
    externalId: str                          # required, External vendor's event ID
    summary: str | null                      # required, Event summary (nullable)
    startsAt: Date                           # required, Event start time
    endsAt: Date                             # required, Event end time
    status: str                              # required, Event status: 'confirmed', 'tentative', or 'cancelled'

class TimelineOptions:
    """Query options for timeline retrieval"""
    limit: int = 100                         # optional, Maximum number of items to return
    direction: str = desc                    # optional, Sort direction: 'asc' or 'desc' (newest first)

class MessageRow:
    """Database row shape for messages query result"""
    id: str                                  # required
    conversation_id: str                     # required
    direction: str                           # required
    channel: str                             # required
    subject: str | null                      # required
    body: str | null                         # required
    received_at: Date | null                 # required
    created_at: Date                         # required

class EventRow:
    """Database row shape for calendar events query result"""
    id: str                                  # required
    external_vendor: str                     # required
    external_id: str                         # required
    summary: str | null                      # required
    starts_at: Date                          # required
    ends_at: Date                            # required
    status: str                              # required

CustomerId = primitive  # Customer identifier type (imported from domain/types)

TenantId = primitive  # Tenant identifier type (imported from domain/types)

ConversationId = primitive  # Conversation identifier type (imported from persistence/conversations)

async def getConversationTimeline(
    tenantId: TenantId,
    customerId: CustomerId,
    options: TimelineOptions = {},
) -> Promise<TimelineItem[]>:
    """
    Retrieves a chronologically merged timeline of messages and calendar events for a specific customer within a tenant. Executes two parallel database queries (messages and external_calendar_events), transforms rows to timeline items, sorts by occurredAt, and returns up to the specified limit.

    Preconditions:
      - tenantId must be valid
      - customerId must be valid
      - options.limit (if provided) should be a positive integer
      - options.direction (if provided) must be 'asc' or 'desc'

    Postconditions:
      - Returns array of TimelineItem sorted by occurredAt
      - Result contains at most options.limit items (default 100)
      - Items are sorted descending by default (newest first)
      - Messages use received_at ?? created_at as occurredAt
      - Calendar events use starts_at as occurredAt
      - Message previews are truncated to 200 characters

    Errors:
      - DatabaseConnectionError (DatabaseError): withTenant fails to establish database connection
      - QueryExecutionError (DatabaseError): Either messages or events query fails
      - InvalidTenantError (ValidationError): tenantId does not correspond to valid tenant

    Side effects: Reads from 'messages' table filtered by customer_id, Reads from 'external_calendar_events' and 'external_calendar_event_customers' tables via JOIN, Executes two parallel database queries via withTenant
    Idempotent: no
    """
    ...

def messageRowToItem(
    row: MessageRow,
) -> TimelineItem:
    """
    Transforms a database MessageRow into a TimelineItem of type 'message'. Determines occurredAt as received_at ?? created_at, truncates body to 200 character preview.

    Preconditions:
      - row must have valid id, conversation_id, direction, channel
      - row.created_at must be a valid Date

    Postconditions:
      - Returns TimelineItem with type='message'
      - occurredAt is set to row.received_at if present, else row.created_at
      - preview is first 200 characters of row.body if body is not null, else null
      - conversationId is cast from row.conversation_id string

    Side effects: none
    Idempotent: no
    """
    ...

def eventRowToItem(
    row: EventRow,
) -> TimelineItem:
    """
    Transforms a database EventRow into a TimelineItem of type 'calendar_event'. Sets occurredAt to starts_at.

    Preconditions:
      - row must have valid id, external_vendor, external_id, starts_at, ends_at, status

    Postconditions:
      - Returns TimelineItem with type='calendar_event'
      - occurredAt is set to row.starts_at
      - All row fields are mapped directly to output fields

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TimelineItem', 'MessageTimelineItem', 'CalendarEventTimelineItem', 'TimelineOptions', 'MessageRow', 'EventRow', 'getConversationTimeline', 'DatabaseError', 'ValidationError', 'messageRowToItem', 'eventRowToItem']
