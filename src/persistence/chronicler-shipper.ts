// Persistence helpers for the chronicler-emit cron. Reads recent
// un-shipped events; writes the shipped timestamp after a successful
// POST to canonical Chronicler.
//
// These run with the privileged auth pool (cross-tenant) because
// chronicler aggregates across the whole stack — there's no tenant
// context for the shipper itself. Per-event payload still carries
// tenant_id so chronicler can fan stories out per tenant.

import { getAuthPool } from './auth-pool.js';

export type UnshippedEvent = {
  readonly id: string;
  readonly tenantId: string;
  readonly eventType: string;
  readonly actor: string;
  readonly correlationId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
};

// Read recent un-shipped events. Bounded by `limit` to keep each cron
// run cheap. The partial index `idx_events_chronicler_unshipped`
// makes this a small index-only scan.
export async function readUnshippedEvents(args: {
  limit: number;
  // Skip events older than this — chronicler is forward-looking; if
  // the cron has been down for hours, we don't replay the entire
  // event log. Default: 24h.
  olderThanMs?: number;
}): Promise<readonly UnshippedEvent[]> {
  const pool = getAuthPool();
  const olderThanMs = args.olderThanMs ?? 24 * 60 * 60_000;
  const r = await pool.query<{
    id: string;
    tenant_id: string;
    event_type: string;
    actor: string;
    correlation_id: string | null;
    payload: Record<string, unknown>;
    occurred_at: Date;
  }>(
    `SELECT id, tenant_id, event_type, actor, correlation_id, payload, occurred_at
       FROM events
      WHERE chronicler_shipped_at IS NULL
        AND occurred_at > now() - ($2::int || ' milliseconds')::interval
      ORDER BY occurred_at ASC
      LIMIT $1`,
    [args.limit, olderThanMs],
  );
  return r.rows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    eventType: row.event_type,
    actor: row.actor,
    correlationId: row.correlation_id,
    payload: row.payload,
    occurredAt: row.occurred_at,
  }));
}

// Mark an event shipped. Idempotent — re-marking already-shipped
// events is a no-op.
export async function markEventShipped(eventId: string): Promise<void> {
  const pool = getAuthPool();
  await pool.query(
    `UPDATE events
        SET chronicler_shipped_at = now()
      WHERE id = $1
        AND chronicler_shipped_at IS NULL`,
    [eventId],
  );
}
