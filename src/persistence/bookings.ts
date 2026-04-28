// Bookings are scheduled service appointments. Time-slot exclusion is
// enforced at the database level via EXCLUDE USING gist (see migration
// 20260427210700). Verified by tests/integration/persistence/exclusion-constraint.test.ts.

import type { CustomerId, TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface Booking {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly resourceId: string;
  readonly scheduledFrom: Date;
  readonly scheduledUntil: Date;
  readonly status: 'scheduled' | 'completed' | 'cancelled' | 'no_show';
}

interface BookingRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly customer_id: string;
  readonly resource_id: string;
  readonly scheduled_range: string; // tstzrange string e.g. '["2026-04-27 14:00:00+00","2026-04-27 15:00:00+00")'
  readonly scheduled_lower: Date;
  readonly scheduled_upper: Date;
  readonly status: Booking['status'];
}

export async function createBooking(
  tenantId: TenantId,
  args: {
    customerId: CustomerId;
    resourceId: string;
    scheduledFrom: Date;
    scheduledUntil: Date;
  },
): Promise<Booking> {
  return withTenant(tenantId, async (client) => {
    // Postgres tstzrange literal: tstzrange('lower', 'upper', '[)')
    const result = await client.query<BookingRow>(
      `INSERT INTO bookings (tenant_id, customer_id, resource_id, scheduled_range)
       VALUES ($1, $2, $3, tstzrange($4::timestamptz, $5::timestamptz, '[)'))
       RETURNING
         id,
         tenant_id,
         customer_id,
         resource_id,
         scheduled_range::text AS scheduled_range,
         lower(scheduled_range) AS scheduled_lower,
         upper(scheduled_range) AS scheduled_upper,
         status`,
      [
        tenantId,
        args.customerId,
        args.resourceId,
        args.scheduledFrom.toISOString(),
        args.scheduledUntil.toISOString(),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert booking returned no row');
    return {
      id: row.id,
      tenantId: row.tenant_id as TenantId,
      customerId: row.customer_id as CustomerId,
      resourceId: row.resource_id,
      scheduledFrom: row.scheduled_lower,
      scheduledUntil: row.scheduled_upper,
      status: row.status,
    };
  });
}
