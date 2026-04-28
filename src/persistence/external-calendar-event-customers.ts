// Calendar-event ↔ customer links. Many-to-many: one event can have
// multiple customer attendees, one customer can be linked to many events.
// Used by the timeline projection to surface calendar items alongside
// messages on a customer-keyed view.

import type { CustomerId, TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface CalendarEventCustomerLink {
  readonly eventId: string;
  readonly customerId: CustomerId;
}

// Idempotent. ON CONFLICT DO NOTHING means re-ingestion is safe.
export async function linkCustomerToCalendarEvent(
  tenantId: TenantId,
  eventId: string,
  customerId: CustomerId,
): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO external_calendar_event_customers (event_id, customer_id, tenant_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id, customer_id) DO NOTHING`,
      [eventId, customerId, tenantId],
    );
  });
}

export async function listCustomerIdsForEvent(
  tenantId: TenantId,
  eventId: string,
): Promise<readonly CustomerId[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ customer_id: string }>(
      `SELECT customer_id FROM external_calendar_event_customers
        WHERE event_id = $1`,
      [eventId],
    );
    return result.rows.map((r) => r.customer_id as CustomerId);
  });
}
