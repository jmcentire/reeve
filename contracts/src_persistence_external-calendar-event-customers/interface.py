# === External Calendar Event Customers (src_persistence_external-calendar-event-customers) v1 ===
#  Dependencies: ../domain/types.js, ./tenant-context.js
# Manages many-to-many links between external calendar events and customers. One event can have multiple customer attendees, and one customer can be linked to many events. Used by the timeline projection to surface calendar items alongside messages on a customer-keyed view. Provides database persistence for the external_calendar_event_customers table.

# Module invariants:
#   - All database operations execute within a tenant context via withTenant
#   - The external_calendar_event_customers table has a unique constraint on (event_id, customer_id)
#   - Many-to-many relationship: one event can have multiple customers, one customer can attend multiple events
#   - Tenant isolation is enforced through tenant_id column and withTenant context wrapper

class CalendarEventCustomerLink:
    """Represents a link between a calendar event and a customer in a many-to-many relationship"""
    eventId: string                          # required, External calendar event identifier
    customerId: CustomerId                   # required, Customer identifier

CustomerId = primitive  # Domain type for customer identifiers (imported from ../domain/types.js)

TenantId = primitive  # Domain type for tenant identifiers (imported from ../domain/types.js)

async def linkCustomerToCalendarEvent(
    tenantId: TenantId,
    eventId: string,
    customerId: CustomerId,
) -> Promise<void>:
    """
    Idempotently links a customer to a calendar event. Uses INSERT ... ON CONFLICT DO NOTHING to ensure re-ingestion is safe. Writes to the external_calendar_event_customers table within a tenant context.

    Preconditions:
      - tenantId must be valid and match tenant context
      - eventId must not be empty
      - customerId must not be empty

    Postconditions:
      - A link exists in external_calendar_event_customers table for (event_id, customer_id, tenant_id)
      - If the link already exists, no change occurs (idempotent)
      - Transaction committed via withTenant wrapper

    Errors:
      - DatabaseConnectionError (runtime_error): Database client unavailable or connection fails
      - TenantContextError (runtime_error): withTenant fails to establish tenant context
      - QueryExecutionError (runtime_error): SQL query execution fails (e.g., constraint violations other than the handled conflict)

    Side effects: Writes to external_calendar_event_customers database table
    Idempotent: yes
    """
    ...

async def listCustomerIdsForEvent(
    tenantId: TenantId,
    eventId: string,
) -> Promise<readonly CustomerId[]>:
    """
    Retrieves all customer IDs linked to a specific calendar event. Queries the external_calendar_event_customers table filtered by event_id within a tenant context.

    Preconditions:
      - tenantId must be valid and match tenant context
      - eventId must not be empty

    Postconditions:
      - Returns an array of CustomerId values linked to the event
      - Returns empty array if no customers are linked to the event
      - Array is readonly (immutable)

    Errors:
      - DatabaseConnectionError (runtime_error): Database client unavailable or connection fails
      - TenantContextError (runtime_error): withTenant fails to establish tenant context
      - QueryExecutionError (runtime_error): SQL query execution fails

    Side effects: Reads from external_calendar_event_customers database table
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CalendarEventCustomerLink', 'linkCustomerToCalendarEvent', 'runtime_error', 'listCustomerIdsForEvent']
