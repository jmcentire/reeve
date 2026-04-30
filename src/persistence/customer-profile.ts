// Customer profile projection. Aggregates the per-customer view used by
// the operator chat's render_customer_profile tool: identity, all
// known emails, recent timeline. Tenant-scoped via withTenant.
//
// Lives next to conversation-timeline.ts as a peer projection. Keeping
// this thin (one query for the profile, one for emails, plus a call
// into the existing timeline) — the price of clarity is two extra
// round trips, which at single-customer-detail scale is fine.

import type { CustomerId, TenantId } from '../domain/types.js';
import type { Customer } from '../domain/types.js';
import { type TimelineItem, getConversationTimeline } from './conversation-timeline.js';
import { withTenant } from './tenant-context.js';

export interface CustomerProfile {
  readonly customer: Customer;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly messageCount: number;
  readonly firstSeenAt: Date | null;
  readonly pendingActionCount: number;
  readonly recentTimeline: readonly TimelineItem[];
}

interface CustomerRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly display_name: string | null;
  readonly notes: string | null;
  readonly status: 'active' | 'archived' | 'merged';
  readonly merged_into_id: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

interface SummaryRow {
  readonly message_count: string;
  readonly first_seen_at: Date | null;
}

export async function getCustomerProfile(
  tenantId: TenantId,
  customerId: CustomerId,
  options: { timelineLimit?: number } = {},
): Promise<CustomerProfile | null> {
  return withTenant(tenantId, async (client) => {
    const customerResult = await client.query<CustomerRow>(
      `SELECT id, tenant_id, display_name, notes, status, merged_into_id, created_at, updated_at
         FROM customers WHERE id = $1`,
      [customerId],
    );
    const cRow = customerResult.rows[0];
    if (!cRow) return null;
    const customer: Customer = {
      id: cRow.id as CustomerId,
      tenantId: cRow.tenant_id as TenantId,
      displayName: cRow.display_name,
      notes: cRow.notes,
      status: cRow.status,
      mergedIntoId: cRow.merged_into_id ? (cRow.merged_into_id as CustomerId) : null,
      createdAt: cRow.created_at,
      updatedAt: cRow.updated_at,
    };

    const emailsResult = await client.query<{ email: string }>(
      `SELECT email::text AS email FROM customer_emails
        WHERE customer_id = $1 ORDER BY created_at ASC`,
      [customerId],
    );
    const emails = emailsResult.rows.map((r) => r.email);

    const phonesResult = await client.query<{ phone_e164: string }>(
      `SELECT phone_e164 FROM customer_phones
        WHERE customer_id = $1 ORDER BY created_at ASC`,
      [customerId],
    );
    const phones = phonesResult.rows.map((r) => r.phone_e164);

    const summaryResult = await client.query<SummaryRow>(
      `SELECT count(*)::text AS message_count, min(COALESCE(received_at, created_at)) AS first_seen_at
         FROM messages WHERE customer_id = $1`,
      [customerId],
    );
    const summary = summaryResult.rows[0];
    const messageCount = summary ? Number.parseInt(summary.message_count, 10) : 0;
    const firstSeenAt = summary ? summary.first_seen_at : null;

    // Pending actions for this customer — what the operator hasn't yet
    // dispositioned. Surfacing the count on the profile card lets the
    // operator see "Bob has 2 things waiting" at a glance without
    // scanning the queue.
    const pendingResult = await client.query<{ pending_count: string }>(
      `SELECT count(*)::text AS pending_count FROM actions
        WHERE customer_id = $1 AND disposition = 'pending'`,
      [customerId],
    );
    const pendingActionCount = pendingResult.rows[0]
      ? Number.parseInt(pendingResult.rows[0].pending_count, 10)
      : 0;

    const recentTimeline = await getConversationTimeline(tenantId, customerId, {
      limit: options.timelineLimit ?? 10,
      direction: 'desc',
    });

    return {
      customer,
      emails,
      phones,
      messageCount,
      firstSeenAt,
      pendingActionCount,
      recentTimeline,
    };
  });
}
