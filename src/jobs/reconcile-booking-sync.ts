// GAP-F-003 durability (kindex 40a3718ecc1e): the outbound shipper proposes a
// booking's HCP (Housecall Pro) sync best-effort — shipBookAppointment commits
// the booking, marks the action shipped, then attempts proposeFsmSyncAction and
// only logs on failure. A transient failure there (DB blip during preflight /
// decide / createAction) left the booking with NO sync action and NO retry: the
// booking exists in Reeve but never reaches the operator's FSM.
//
// This reconciler makes that intent durable: on a cron it finds HCP-connected
// tenants' recent scheduled bookings that still have no sync_booking_to_fsm
// action and RE-PROPOSES the sync (idempotent — proposeFsmSyncAction creates a
// governed action that the shipper + F-006/F-007 manifest dedup). A booking that
// stays unsynced past the stuck threshold is alerted so a human can look.

import { logger } from '../observability/logger.js';
import { listScheduledBookingsMissingFsmSync } from '../persistence/bookings.js';
import { getFsmConnection } from '../persistence/fsm.js';
import { listAllActiveTenants } from '../persistence/tenants.js';
import { proposeFsmSyncAction } from './sync-booking-to-fsm.js';

// Look back far enough to catch a booking whose sync proposal failed, but not so
// far that long-settled bookings are reconsidered indefinitely.
const LOOKBACK_MS = 24 * 60 * 60 * 1000; // 24h
// A booking unsynced past this is a STUCK intent → alert. The re-propose still
// runs; the alert tells a human the automatic path has not converged.
const STUCK_THRESHOLD_MS = 60 * 60 * 1000; // 1h

export interface BookingSyncReconcileResult {
  readonly tenantsChecked: number; // HCP-connected tenants inspected
  readonly reproposed: number; // sync actions (re-)created
  readonly stuck: number; // bookings unsynced past the threshold
  readonly failed: number; // per-booking re-propose errors (will retry)
}

// Re-propose the FSM sync for any HCP-connected tenant's recent booking that is
// missing its sync action. `now` is injectable for tests.
export async function reconcileBookingFsmSync(args?: {
  readonly now?: number;
}): Promise<BookingSyncReconcileResult> {
  const now = args?.now ?? Date.now();
  const since = new Date(now - LOOKBACK_MS);
  const tenants = await listAllActiveTenants();
  let tenantsChecked = 0;
  let reproposed = 0;
  let stuck = 0;
  let failed = 0;

  for (const tenant of tenants) {
    // Only HCP-connected tenants sync bookings to an FSM; for everyone else a
    // booking legitimately has no sync action (proposeFsmSyncAction no-ops), so
    // skip them — otherwise their bookings would look perpetually "unsynced".
    const conn = await getFsmConnection(tenant.id);
    if (!conn || !conn.active || conn.fsmProvider !== 'housecallpro') continue;
    tenantsChecked += 1;

    let missing: Awaited<ReturnType<typeof listScheduledBookingsMissingFsmSync>>;
    try {
      missing = await listScheduledBookingsMissingFsmSync(tenant.id, since);
    } catch (err) {
      failed += 1;
      logger.error(
        { tenantId: tenant.id, err: err instanceof Error ? err.message : String(err) },
        'booking-fsm-sync reconciler: failed to list unsynced bookings; continuing',
      );
      continue;
    }

    for (const { booking, createdAt } of missing) {
      if (now - createdAt.getTime() > STUCK_THRESHOLD_MS) {
        stuck += 1;
        logger.warn(
          { tenantId: tenant.id, bookingId: booking.id, ageMs: now - createdAt.getTime() },
          'booking-fsm-sync reconciler: STUCK booking has no FSM sync action past the threshold; re-proposing',
        );
      }
      try {
        const action = await proposeFsmSyncAction({
          tenantId: tenant.id,
          booking,
          correlationId: booking.id,
        });
        if (action) reproposed += 1;
      } catch (err) {
        failed += 1;
        logger.error(
          {
            tenantId: tenant.id,
            bookingId: booking.id,
            err: err instanceof Error ? err.message : String(err),
          },
          'booking-fsm-sync reconciler: re-propose failed; will retry next cycle',
        );
      }
    }
  }
  return { tenantsChecked, reproposed, stuck, failed };
}
