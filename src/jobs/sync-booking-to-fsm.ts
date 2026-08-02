// FSM booking → job sync. When a Reeve booking is created and the
// tenant has an active FSM connection (Housecall Pro), the corresponding
// FSM customer + job are created. The booking is the source of truth in
// Reeve; the FSM job is a projection.
//
// GAP-F-003: this used to be a fire-and-forget hook invoked from
// persistence/bookings.ts via a dynamic import('../jobs/...') — a
// persistence → jobs boundary evasion that performed real external HCP
// mutations (createCustomer / createJob) with NO decision / policy /
// preflight / idempotency / audit. It is now modelled as a first-class
// PROPOSED ACTION ('sync_booking_to_fsm') that flows through the normal
// propose → hypervisor → shipper path like book_appointment:
//   - proposeFsmSyncAction (below) is called by the SHIPPER's
//     book_appointment handler after createBooking, in the jobs layer
//     (which may import the hypervisor). It runs decideWithPolicies and
//     records a governed action.
//   - performFsmSync is the side-effecting half, invoked by the
//     shipper's sync_booking_to_fsm handler INSIDE the operation_manifest
//     wrap (idempotency, GAP-F-006) and behind the Signet capability
//     gate (GAP-F-001/F-003 capability map entry for housecallpro/
//     api_key). Errors propagate so the shipper records the failure on
//     the action rather than silently swallowing them.

import { HousecallProAdapter } from '../adapters/fsm/housecallpro.js';
import type { FsmProvider } from '../adapters/fsm/interface.js';
import type { CreateCustomerArgs, FsmCustomerId } from '../adapters/fsm/types.js';
import type { CustomerId, TenantId } from '../domain/types.js';
import { classifyAction } from '../hypervisor/classifier.js';
import { decideWithPolicies, policyRationaleFields } from '../hypervisor/decision.js';
import { getCurrentPhase } from '../hypervisor/phase.js';
import { logger } from '../observability/logger.js';
import {
  type Action,
  createAction,
  createAutoShippedAction,
  findFsmSyncActionByBookingId,
} from '../persistence/actions.js';
import type { Booking } from '../persistence/bookings.js';
import {
  findFsmCustomerByReeveId,
  getFsmConnection,
  linkCustomerToFsm,
  linkJobToFsm,
} from '../persistence/fsm.js';
import { withTenant } from '../persistence/tenant-context.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';

const defaultHcp = new HousecallProAdapter();

export const SYNC_BOOKING_TO_FSM_ACTION_TYPE = 'sync_booking_to_fsm';

// GAP-F-003: propose the governed FSM-sync action for a freshly created
// booking. Called by the shipper's book_appointment handler (jobs layer)
// right after createBooking. Runs the hypervisor decision so the action
// lands in the right state:
//   - decision 'ship'  → auto-shipped action (approved + auto_shipped),
//     which the shipper will execute behind the capability + manifest
//     gates and re-validate via the F-002 ship-time decision gate.
//   - decision 'queue' → pending action (Phase 1: every action queues for
//     operator review, including this projection).
//   - decision 'reject' → rejected action (capability/policy denial) — no
//     side effect, recorded for audit.
//
// No-ops (returns null, no action created) when the tenant has no active
// Housecall Pro connection — there is nothing to sync.
export async function proposeFsmSyncAction(args: {
  readonly tenantId: TenantId;
  readonly booking: Booking;
  readonly correlationId?: string | null;
}): Promise<Action | null> {
  const { tenantId, booking } = args;

  const conn = await getFsmConnection(tenantId);
  if (!conn || !conn.active || conn.fsmProvider !== 'housecallpro') {
    // No FSM connected, or Jobber (stub). Nothing to project.
    return null;
  }

  const actionType = SYNC_BOOKING_TO_FSM_ACTION_TYPE;
  const payload: Record<string, unknown> = {
    bookingId: booking.id,
    customerId: booking.customerId,
    fsmProvider: 'housecallpro',
  };
  const reviewClass = classifyAction({ actionType, payload });
  const phase = await getCurrentPhase(tenantId, actionType);
  const signetPreflight = await getSignet().preflight({ tenantId, actionType });
  const decisionResult = await decideWithPolicies({
    tenantId,
    actionType,
    reviewClass,
    confidence: 1, // deterministic projection of an already-approved booking
    phase,
    payload,
    signetPreflight,
  });
  const { decision } = decisionResult;

  const rationale: Record<string, unknown> = {
    hypervisor_decision: decision.kind,
    hypervisor_reason: decision.reason,
    origin: 'booking_created',
    reeve_booking_id: booking.id,
    // GAP-F-016: preserve the structured policy violations + snapshot hash +
    // any policy-unavailability on the action instead of discarding them.
    ...policyRationaleFields(decisionResult),
  };

  const base = {
    proposedBy: 'scheduler' as const,
    actionType,
    reviewClass,
    confidence: 1,
    payload,
    rationale,
    proposalAuthority: signetPreflight,
    customerId: booking.customerId as CustomerId,
    correlationId: args.correlationId ?? booking.id,
  };

  try {
    if (decision.kind === 'ship') {
      // Auto-decided: lands disposition='approved' + auto_shipped=true so
      // the shipper executes it, and the F-002 ship-time gate re-validates
      // (a phase demotion / re-classification since now would requeue it).
      return await createAutoShippedAction(tenantId, base);
    }

    return await createAction(tenantId, {
      ...base,
      disposition: decision.kind === 'reject' ? 'rejected' : 'pending',
    });
  } catch (err) {
    // The booking-sync reconciler may be invoked twice before either caller
    // observes the action. The unique index is the hard gate; on the loser
    // path, return the already-created governed action instead of creating a
    // second HCP projection intent.
    if (isSyncBookingUniqueViolation(err)) {
      const existing = await findFsmSyncActionByBookingId(tenantId, booking.id);
      if (existing) return existing;
    }
    throw err;
  }
}

function isSyncBookingUniqueViolation(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    'constraint' in err &&
    (err as { code?: string }).code === '23505' &&
    (err as { constraint?: string }).constraint === 'actions_sync_booking_to_fsm_unique'
  );
}

// GAP-F-003: the side-effecting half — create the FSM customer (if not
// already linked) and the FSM job for a booking. Invoked by the shipper's
// sync_booking_to_fsm handler, INSIDE the operation_manifest wrap and
// AFTER the Signet capability gate. Unlike the old hook this does NOT
// swallow errors: pre-dispatch failures stay failed, while any error after
// a createCustomer/createJob dispatch marker becomes unknown_outcome +
// quarantined so the shipper never duplicates a vendor record. Returns the
// FSM job id.
export async function performFsmSync(args: {
  readonly tenantId: TenantId;
  readonly booking: Booking;
  readonly signet?: SignetClient;
  readonly fsmProvider?: FsmProvider;
  readonly markDispatchAttempted?: () => Promise<void>;
}): Promise<{ readonly fsmJobId: string }> {
  const { tenantId, booking } = args;
  const signet = args.signet ?? getSignet();
  const hcp = args.fsmProvider ?? defaultHcp;

  const conn = await getFsmConnection(tenantId);
  if (!conn || !conn.active || conn.fsmProvider !== 'housecallpro') {
    throw new Error(
      `sync_booking_to_fsm: no active housecallpro connection for tenant ${tenantId}`,
    );
  }

  const cred = await signet.get(tenantId, 'housecallpro', 'api_key');
  if (!cred) {
    // Should be caught by the capability gate before dispatch; defensive.
    throw new Error(`sync_booking_to_fsm: missing housecallpro/api_key for tenant ${tenantId}`);
  }
  const auth = { mode: 'api_key' as const, apiKey: cred.value };

  // Resolve Reeve customer → FSM customer id (create on first sync).
  const linked = await findFsmCustomerByReeveId(tenantId, {
    fsmProvider: 'housecallpro',
    reeveCustomerId: booking.customerId,
  });
  let fsmCustomerId: FsmCustomerId | null = linked?.fsmCustomerId
    ? (linked.fsmCustomerId as FsmCustomerId)
    : null;

  if (!fsmCustomerId) {
    const customer = await readReeveCustomer(tenantId, booking.customerId);
    if (!customer) {
      throw new Error(
        `sync_booking_to_fsm: Reeve customer ${booking.customerId} not found for booking ${booking.id}`,
      );
    }
    await args.markDispatchAttempted?.();
    const newFsmCustomer = await hcp.createCustomer(auth, customer);
    fsmCustomerId = newFsmCustomer.id;
    try {
      await linkCustomerToFsm(tenantId, {
        reeveCustomerId: booking.customerId,
        fsmProvider: 'housecallpro',
        fsmCustomerId,
      });
    } catch (err) {
      throw new Error(
        `sync_booking_to_fsm: HCP customer ${fsmCustomerId} created but local customer link failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  const summary = booking.notes ?? `Booking ${booking.id.slice(0, 8)}`;
  await args.markDispatchAttempted?.();
  const job = await hcp.createJob(auth, {
    customerId: fsmCustomerId,
    summary,
    scheduledStart: booking.scheduledFrom,
    scheduledEnd: booking.scheduledUntil,
    ...(booking.notes ? { notes: booking.notes } : {}),
  });
  try {
    await linkJobToFsm(tenantId, {
      reeveBookingId: booking.id,
      fsmProvider: 'housecallpro',
      fsmJobId: job.id,
      syncStatus: 'synced',
      lastStatus: job.status,
    });
  } catch (err) {
    throw new Error(
      `sync_booking_to_fsm: HCP job ${job.id} created but local job link failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  logger.info({ tenantId, booking_id: booking.id, fsm_job_id: job.id }, 'fsm.booking_synced');
  return { fsmJobId: job.id };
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
