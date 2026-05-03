// First-party projections registered at module load. Each is a
// pure read over reeve's persistence, scoped per-tenant via
// withTenant. The projection registry consumes these; the gated
// readProjection() entry point in ./api.ts is the only path
// plugins use to invoke them.
//
// Tier classification per docs/marketplace-threat-model.md:
//   - T0: metadata-only views; counts; non-PII summaries
//   - T1: views including message bodies, customer profiles, PII
//   - T2: views over financial / health data
//
// Adding a projection: write the function below, give it a stable
// dot-separated name, classify the tier, register it. The
// projection's argument shape is unenforced today (Record<string,
// unknown>); each projection validates its own args. v1+ may add a
// schema layer.

import type { TenantId } from '../../domain/types.js';
import { withTenant } from '../../persistence/tenant-context.js';
import { registerProjection } from './registry.js';

// customers.list — metadata summary of customers in the tenant.
// Returns id, displayName (operator-defined, not clinical), status,
// createdAt, and last-message timestamp. Excludes notes (often
// PII), email/phone (PII), and full message threads. T0.
registerProjection({
  name: 'customers.list',
  description: 'List customers in the tenant: id, displayName, status, createdAt.',
  minimumTier: 'T0',
  fn: async (tenantId: TenantId, args: Readonly<Record<string, unknown>>) => {
    const limit = readNumber(args.limit, 100);
    return withTenant(tenantId, async (client) => {
      const result = await client.query<{
        id: string;
        display_name: string | null;
        status: string;
        created_at: Date;
      }>(
        `SELECT id, display_name, status, created_at
           FROM customers
          ORDER BY created_at DESC
          LIMIT $1`,
        [limit],
      );
      return result.rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        status: row.status,
        createdAt: row.created_at.toISOString(),
      }));
    });
  },
});

// messages.metadata — message records WITHOUT body text. Includes
// id, conversation_id, customer_id, channel, direction, received_at,
// has_external_id (so the plugin knows the message hit the wire).
// T0 — no body access. A 'messages.full' projection (T1, body
// included) lands when an actual T1 plugin needs it.
registerProjection({
  name: 'messages.metadata',
  description:
    'Message records WITHOUT body text. id, conversationId, customerId, channel, direction, receivedAt.',
  minimumTier: 'T0',
  fn: async (tenantId: TenantId, args: Readonly<Record<string, unknown>>) => {
    const limit = readNumber(args.limit, 200);
    const since = readDate(args.since);
    return withTenant(tenantId, async (client) => {
      const sinceClause = since ? 'AND received_at >= $2' : '';
      const params: unknown[] = since ? [limit, since.toISOString()] : [limit];
      const result = await client.query<{
        id: string;
        conversation_id: string;
        customer_id: string;
        channel: string;
        direction: string;
        received_at: Date;
        external_vendor: string | null;
      }>(
        `SELECT id, conversation_id, customer_id, channel, direction, received_at, external_vendor
           FROM messages
          WHERE 1=1 ${sinceClause}
          ORDER BY received_at DESC
          LIMIT $1`,
        params,
      );
      return result.rows.map((row) => ({
        id: row.id,
        conversationId: row.conversation_id,
        customerId: row.customer_id,
        channel: row.channel,
        direction: row.direction,
        receivedAt: row.received_at.toISOString(),
        externalVendor: row.external_vendor,
      }));
    });
  },
});

// events.tenant_summary — aggregate counts of events by type over
// a window. Useful for plugins that monitor tenant activity (a
// HIPAA-audit plugin counting reads of customer records, a
// usage-monitoring plugin tracking action proposals). No event
// payloads exposed — those can contain action-specific fields the
// plugin shouldn't see. T0.
registerProjection({
  name: 'events.tenant_summary',
  description:
    'Aggregate counts of events by event_type over a configurable window. No payloads exposed.',
  minimumTier: 'T0',
  fn: async (tenantId: TenantId, args: Readonly<Record<string, unknown>>) => {
    const since = readDate(args.since) ?? new Date(Date.now() - 24 * 60 * 60 * 1000);
    return withTenant(tenantId, async (client) => {
      const result = await client.query<{ event_type: string; count: string }>(
        `SELECT event_type, COUNT(*)::text AS count
           FROM events
          WHERE occurred_at >= $1
          GROUP BY event_type
          ORDER BY event_type ASC`,
        [since.toISOString()],
      );
      return result.rows.map((row) => ({
        eventType: row.event_type,
        count: Number(row.count),
      }));
    });
  },
});

function readNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return fallback;
}

function readDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
