// Append-only event log. Application-level entry point for emitting events;
// database triggers (Sprint 5+) will also write here automatically.
// Immutability is enforced by triggers in the migration; verified by
// tests/integration/persistence/event-immutability.test.ts.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface DomainEvent {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly eventType: string;
  readonly actor: string;
  readonly correlationId: string | null;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: Date;
}

interface EventRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly event_type: string;
  readonly actor: string;
  readonly correlation_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly occurred_at: Date;
}

export async function appendEvent(
  tenantId: TenantId,
  args: {
    eventType: string;
    actor: string;
    correlationId?: string | null;
    payload?: Record<string, unknown>;
  },
): Promise<DomainEvent> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<EventRow>(
      `INSERT INTO events (tenant_id, event_type, actor, correlation_id, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id, tenant_id, event_type, actor, correlation_id, payload, occurred_at`,
      [
        tenantId,
        args.eventType,
        args.actor,
        args.correlationId ?? null,
        JSON.stringify(args.payload ?? {}),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert event returned no row');
    return {
      id: row.id,
      tenantId: row.tenant_id as TenantId,
      eventType: row.event_type,
      actor: row.actor,
      correlationId: row.correlation_id,
      payload: row.payload,
      occurredAt: row.occurred_at,
    };
  });
}
