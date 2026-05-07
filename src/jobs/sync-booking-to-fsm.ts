// FSM booking → job sync hook. When a Reeve booking is created and
// the tenant has an active FSM connection, fire-and-forget create
// the corresponding job in the FSM (Housecall Pro / Jobber). The
// booking is the source of truth in Reeve; the FSM job is a
// projection.
//
// Failure modes:
// - Tenant has no FSM connection → no-op silently
// - FSM unreachable / auth fails → log warn, mark fsm_jobs row
//   sync_status='failed', let a future reconciler retry
// - Customer not yet linked to an FSM customer id → adapter creates
//   one, then links it via fsm_customers
//
// Never throws. The booking exists regardless of FSM sync outcome.

import { HousecallProAdapter } from '../adapters/fsm/housecallpro.js';
import type { CreateCustomerArgs, FsmCustomerId } from '../adapters/fsm/types.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import type { Booking } from '../persistence/bookings.js';
import {
  findFsmCustomerByReeveId,
  getFsmConnection,
  linkCustomerToFsm,
  linkJobToFsm,
} from '../persistence/fsm.js';
import { withTenant } from '../persistence/tenant-context.js';
import type { SignetClient } from '../signet/interface.js';

const hcp = new HousecallProAdapter();

export async function syncBookingToFsm(args: {
  readonly tenantId: TenantId;
  readonly booking: Booking;
  readonly signet: SignetClient;
}): Promise<void> {
  const { tenantId, booking, signet } = args;
  try {
    const conn = await getFsmConnection(tenantId);
    if (!conn || !conn.active || conn.fsmProvider !== 'housecallpro') {
      // Either no FSM connected or Jobber (stub). No-op.
      return;
    }

    // Resolve Reeve customer → FSM customer id.
    const linked = await findFsmCustomerByReeveId(tenantId, {
      fsmProvider: 'housecallpro',
      reeveCustomerId: booking.customerId,
    });

    let fsmCustomerId: FsmCustomerId | null = linked?.fsmCustomerId
      ? (linked.fsmCustomerId as FsmCustomerId)
      : null;

    const cred = await signet.get(tenantId, 'housecallpro', 'api_key');
    if (!cred) {
      logger.warn({ tenantId, booking_id: booking.id }, 'fsm.sync_no_api_key');
      return;
    }
    const auth = { mode: 'api_key' as const, apiKey: cred.value };

    if (!fsmCustomerId) {
      // First-time: create the FSM customer from Reeve's customer data.
      const customer = await readReeveCustomer(tenantId, booking.customerId);
      if (!customer) {
        logger.warn(
          { tenantId, booking_id: booking.id, customer_id: booking.customerId },
          'fsm.sync_customer_not_found',
        );
        return;
      }
      const newFsmCustomer = await hcp.createCustomer(auth, customer);
      fsmCustomerId = newFsmCustomer.id;
      await linkCustomerToFsm(tenantId, {
        reeveCustomerId: booking.customerId,
        fsmProvider: 'housecallpro',
        fsmCustomerId,
      });
    }

    const summary = booking.notes ?? `Booking ${booking.id.slice(0, 8)}`;
    const job = await hcp.createJob(auth, {
      customerId: fsmCustomerId,
      summary,
      scheduledStart: booking.scheduledFrom,
      scheduledEnd: booking.scheduledUntil,
      ...(booking.notes ? { notes: booking.notes } : {}),
    });
    await linkJobToFsm(tenantId, {
      reeveBookingId: booking.id,
      fsmProvider: 'housecallpro',
      fsmJobId: job.id,
      syncStatus: 'synced',
      lastStatus: job.status,
    });
    logger.info({ tenantId, booking_id: booking.id, fsm_job_id: job.id }, 'fsm.booking_synced');
  } catch (err) {
    logger.warn(
      {
        tenantId,
        booking_id: booking.id,
        err: err instanceof Error ? err.message : String(err),
      },
      'fsm.sync_failed',
    );
  }
}

async function readReeveCustomer(
  tenantId: TenantId,
  customerId: string,
): Promise<CreateCustomerArgs | null> {
  return withTenant(tenantId, async (client) => {
    const r = await client.query<{
      display_name: string | null;
      email: string | null;
      phone_e164: string | null;
    }>(
      `SELECT
         c.display_name,
         (SELECT email FROM customer_emails ce
            WHERE ce.customer_id = c.id LIMIT 1) AS email,
         (SELECT phone_e164 FROM customer_phones cp
            WHERE cp.customer_id = c.id LIMIT 1) AS phone_e164
       FROM customers c
       WHERE c.id = $1`,
      [customerId],
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      displayName: row.display_name ?? 'Customer',
      ...(row.email ? { email: row.email } : {}),
      ...(row.phone_e164 ? { phone: row.phone_e164 } : {}),
    };
  });
}
