// Bookings are scheduled service appointments. Time-slot exclusion is
// enforced at the database level via EXCLUDE USING gist (see migration
// 20260427210700). Verified by tests/integration/persistence/exclusion-constraint.test.ts.
//
// The Scheduler agent reads listBookings* and proposes book/reschedule/
// cancel actions; the outbound shipper invokes the corresponding
// mutator (createBooking / rescheduleBooking / cancelBooking) once the
// operator approves.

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
  readonly supplies: readonly string[];
  readonly notes: string | null;
}

interface BookingRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly customer_id: string;
  readonly resource_id: string;
  readonly scheduled_lower: Date;
  readonly scheduled_upper: Date;
  readonly status: Booking['status'];
  readonly supplies: string[] | null;
  readonly notes: string | null;
}

const BOOKING_COLUMNS = `id,
        tenant_id,
        customer_id,
        resource_id,
        lower(scheduled_range) AS scheduled_lower,
        upper(scheduled_range) AS scheduled_upper,
        status,
        supplies,
        notes`;

function rowToBooking(row: BookingRow): Booking {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    customerId: row.customer_id as CustomerId,
    resourceId: row.resource_id,
    scheduledFrom: row.scheduled_lower,
    scheduledUntil: row.scheduled_upper,
    status: row.status,
    supplies: row.supplies ?? [],
    notes: row.notes,
  };
}

export interface CreateBookingArgs {
  readonly customerId: CustomerId;
  readonly resourceId: string;
  readonly scheduledFrom: Date;
  readonly scheduledUntil: Date;
  readonly supplies?: readonly string[];
  readonly notes?: string | null;
}

export async function createBooking(tenantId: TenantId, args: CreateBookingArgs): Promise<Booking> {
  // GAP-F-003: createBooking persists the booking ONLY. It used to
  // fire-and-forget the FSM sync via a dynamic import('../jobs/...') — a
  // persistence → jobs boundary evasion that ran real external HCP
  // mutations with no decision / policy / preflight / idempotency /
  // audit. The FSM sync is now a first-class proposed action
  // ('sync_booking_to_fsm') routed through the hypervisor + shipper;
  // the SHIPPER's book_appointment handler calls proposeFsmSyncAction
  // after createBooking (jobs layer, which may import the hypervisor).
  // Persistence stays a pure DB write with no cross-layer coupling.
  return withTenant(tenantId, async (client) => {
    const result = await client.query<BookingRow>(
      `INSERT INTO bookings (
          tenant_id, customer_id, resource_id, scheduled_range, supplies, notes
        )
        VALUES (
          $1, $2, $3,
          tstzrange($4::timestamptz, $5::timestamptz, '[)'),
          $6, $7
        )
        RETURNING ${BOOKING_COLUMNS}`,
      [
        tenantId,
        args.customerId,
        args.resourceId,
        args.scheduledFrom.toISOString(),
        args.scheduledUntil.toISOString(),
        args.supplies && args.supplies.length > 0 ? [...args.supplies] : null,
        args.notes ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert booking returned no row');
    return rowToBooking(row);
  });
}

// GAP-F-003 durability (kindex 40a3718ecc1e): still-scheduled bookings that
// have NO sync_booking_to_fsm action — i.e., their HCP sync was never proposed
// because the shipper's best-effort proposeFsmSyncAction failed. The
// booking-sync reconciler re-proposes these for HCP-connected tenants. There is
// intentionally no created_at cutoff: a missing projection intent must remain
// visible until the booking is no longer scheduled.
// Tenant-scoped (RLS): the NOT EXISTS subquery only sees this tenant's actions,
// and the sync action carries the booking id at payload->>'bookingId'.
export async function listScheduledBookingsMissingFsmSync(
  tenantId: TenantId,
): Promise<readonly { readonly booking: Booking; readonly createdAt: Date }[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<BookingRow & { created_at: Date }>(
      `SELECT ${BOOKING_COLUMNS}, created_at
         FROM bookings
        WHERE status = 'scheduled'
          AND NOT EXISTS (
            SELECT 1 FROM actions a
             WHERE a.action_type = 'sync_booking_to_fsm'
               AND a.payload->>'bookingId' = bookings.id::text
          )
        ORDER BY created_at`,
      [],
    );
    return result.rows.map((row) => ({ booking: rowToBooking(row), createdAt: row.created_at }));
  });
}

export async function getBookingById(
  tenantId: TenantId,
  bookingId: string,
): Promise<Booking | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<BookingRow>(
      `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = $1`,
      [bookingId],
    );
    const row = result.rows[0];
    return row ? rowToBooking(row) : null;
  });
}

// All scheduled bookings for a resource that overlap the given window.
// Used by the Scheduler agent's get_day_schedule tool. Cancelled and
// completed bookings are excluded — they don't constrain what's
// schedulable today.
export async function listScheduledBookingsForResource(
  tenantId: TenantId,
  resourceId: string,
  windowFrom: Date,
  windowUntil: Date,
): Promise<readonly Booking[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<BookingRow>(
      `SELECT ${BOOKING_COLUMNS}
         FROM bookings
        WHERE resource_id = $1
          AND status = 'scheduled'
          AND scheduled_range &&
              tstzrange($2::timestamptz, $3::timestamptz, '[)')
        ORDER BY lower(scheduled_range) ASC`,
      [resourceId, windowFrom.toISOString(), windowUntil.toISOString()],
    );
    return result.rows.map(rowToBooking);
  });
}

// All scheduled bookings across all resources within a window. Used
// when the Scheduler is reasoning about reassigning a customer to a
// different resource ("can the other plumber take this?"). Capped at
// 200 — a single tenant scheduling more than 200 jobs in a window
// has bigger problems than this query's pagination.
export async function listScheduledBookingsInWindow(
  tenantId: TenantId,
  windowFrom: Date,
  windowUntil: Date,
): Promise<readonly Booking[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<BookingRow>(
      `SELECT ${BOOKING_COLUMNS}
         FROM bookings
        WHERE status = 'scheduled'
          AND scheduled_range &&
              tstzrange($1::timestamptz, $2::timestamptz, '[)')
        ORDER BY lower(scheduled_range) ASC
        LIMIT 200`,
      [windowFrom.toISOString(), windowUntil.toISOString()],
    );
    return result.rows.map(rowToBooking);
  });
}

export interface RescheduleBookingArgs {
  readonly newScheduledFrom: Date;
  readonly newScheduledUntil: Date;
  readonly notes?: string | null;
}

// Updates the scheduled_range on a still-scheduled booking. The DB's
// EXCLUDE constraint ensures the new range doesn't overlap any other
// scheduled booking on the same (tenant, resource); a constraint
// violation surfaces here as a Postgres error. Idempotent in the sense
// that calling twice with the same range is harmless; a status check
// guards against rescheduling a cancelled or completed booking.
export async function rescheduleBooking(
  tenantId: TenantId,
  bookingId: string,
  args: RescheduleBookingArgs,
): Promise<Booking> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<BookingRow>(
      `UPDATE bookings
          SET scheduled_range =
                tstzrange($1::timestamptz, $2::timestamptz, '[)'),
              notes = COALESCE($3, notes)
        WHERE id = $4
          AND status = 'scheduled'
        RETURNING ${BOOKING_COLUMNS}`,
      [
        args.newScheduledFrom.toISOString(),
        args.newScheduledUntil.toISOString(),
        args.notes ?? null,
        bookingId,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(
        `rescheduleBooking: booking ${bookingId} not found or not in 'scheduled' status`,
      );
    }
    return rowToBooking(row);
  });
}

// Marks the booking as cancelled. Once cancelled, it leaves the
// EXCLUDE constraint set (cancelled rows are excluded by the
// constraint's WHERE clause), freeing the slot for re-booking. The
// reason is appended to notes for the audit trail; we don't have a
// dedicated cancellation_reason column today and the operator can
// always read the action's payload for the canonical reason.
export async function cancelBooking(
  tenantId: TenantId,
  bookingId: string,
  reason: string,
): Promise<Booking> {
  return withTenant(tenantId, async (client) => {
    const reasonNote = `cancelled: ${reason}`;
    const result = await client.query<BookingRow>(
      `UPDATE bookings
          SET status = 'cancelled',
              notes = CASE
                WHEN notes IS NULL OR notes = '' THEN $1
                ELSE notes || E'\\n' || $1
              END
        WHERE id = $2
          AND status = 'scheduled'
        RETURNING ${BOOKING_COLUMNS}`,
      [reasonNote, bookingId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`cancelBooking: booking ${bookingId} not found or not in 'scheduled' status`);
    }
    return rowToBooking(row);
  });
}
