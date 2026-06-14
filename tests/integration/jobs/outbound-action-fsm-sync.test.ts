// GAP-F-003: FSM booking-sync governance. createBooking no longer
// fire-and-forgets syncBookingToFsm via a dynamic import('../jobs/...').
// Instead the SHIPPER's book_appointment handler proposes a first-class
// 'sync_booking_to_fsm' action that flows through the hypervisor +
// shipper path, with a Signet capability gate (housecallpro/api_key) +
// operation_manifest idempotency + audit event. The real external HCP
// mutations (createCustomer / createJob) happen ONLY through that
// governed shipper handler.
//
// Real Postgres for actions / bookings / fsm_* tables; a stub FsmProvider
// records calls so the test exercises the governed path without hitting
// Housecall Pro. A stub email sender absorbs any unrelated email actions.

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import type { FsmAuth, FsmProvider } from '../../../src/adapters/fsm/interface.js';
import type {
  CreateCustomerArgs,
  CreateJobArgs,
  FsmCustomer,
  FsmCustomerId,
  FsmJob,
  FsmJobId,
} from '../../../src/adapters/fsm/types.js';
import { shipOpId, shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import { proposeFsmSyncAction } from '../../../src/jobs/sync-booking-to-fsm.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
  listPendingActions,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { listEvents } from '../../../src/persistence/events.js';
import {
  __test_failNextLinkCustomerToFsm,
  __test_failNextLinkJobToFsm,
  __test_resetFsmLinkFaults,
  findFsmJobByVendorId,
  upsertFsmConnection,
} from '../../../src/persistence/fsm.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { getPool } from '../../../src/persistence/pool.js';
import { createResource } from '../../../src/persistence/resources.js';
import { getSignet } from '../../../src/signet/stub.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

afterEach(() => {
  __test_resetFsmLinkFaults();
});

class StubSender implements TenantEmailSender {
  readonly vendor = 'google';
  sends: { tenantId: string; message: TenantOutboundEmail }[] = [];
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push({ tenantId: args.tenantId, message: args.message });
    return { externalId: 'gmail-msg-stub', externalThreadId: 'gmail-thr-stub' };
  }
}

// Stub FsmProvider that records createCustomer / createJob so the test
// can assert the external mutations happen ONLY through the shipper.
class StubFsm implements FsmProvider {
  readonly vendor = 'housecallpro' as const;
  createCustomerCalls: { auth: FsmAuth; args: CreateCustomerArgs }[] = [];
  createJobCalls: { auth: FsmAuth; args: CreateJobArgs }[] = [];
  private custCounter = 0;
  private jobCounter = 0;

  async createCustomer(auth: FsmAuth, args: CreateCustomerArgs): Promise<FsmCustomer> {
    this.createCustomerCalls.push({ auth, args });
    this.custCounter += 1;
    return {
      id: `fsm-cust-${this.custCounter}` as FsmCustomerId,
      displayName: args.displayName,
      email: args.email ?? null,
      phone: args.phone ?? null,
      addressLine1: null,
      city: null,
      state: null,
      postalCode: null,
      extras: {},
    };
  }
  async createJob(auth: FsmAuth, args: CreateJobArgs): Promise<FsmJob> {
    this.createJobCalls.push({ auth, args });
    this.jobCounter += 1;
    return {
      id: `fsm-job-${this.jobCounter}` as FsmJobId,
      customerId: args.customerId,
      status: 'scheduled',
      summary: args.summary,
      scheduledStart: args.scheduledStart,
      scheduledEnd: args.scheduledEnd ?? null,
      assignedTechName: null,
      serviceAddress: null,
      notes: args.notes ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
      extras: {},
    };
  }
  // Unused by the governed sync path; satisfy the interface.
  async listCustomers(): Promise<readonly FsmCustomer[]> {
    return [];
  }
  async getCustomer(): Promise<FsmCustomer | null> {
    return null;
  }
  async listJobs(): Promise<readonly FsmJob[]> {
    return [];
  }
  async getJob(): Promise<FsmJob | null> {
    return null;
  }
  async updateJob(_auth: FsmAuth, _id: FsmJobId): Promise<FsmJob> {
    throw new Error('not used');
  }
  async cancelJob(_auth: FsmAuth, _id: FsmJobId): Promise<FsmJob> {
    throw new Error('not used');
  }
  parseWebhook(): null {
    return null;
  }
}

async function connectHcp(tenantId: never): Promise<void> {
  await upsertFsmConnection(tenantId, {
    fsmProvider: 'housecallpro',
    authMode: 'api_key',
  });
  await getSignet().put({
    tenantId,
    vendor: 'housecallpro',
    credentialKey: 'api_key',
    value: 'hcp-test-key',
  });
}

// Ship a book_appointment action through the shipper, creating the
// booking AND (if HCP is connected) proposing the governed fsm-sync.
async function shipBooking(
  tenantId: never,
  customerId: string,
  resourceId: string,
): Promise<Action> {
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
    role: 'journeyman',
  });
  const action = await createAction(tenantId, {
    proposedBy: 'scheduler',
    actionType: 'book_appointment',
    reviewClass: 'standard',
    confidence: 0.85,
    payload: {
      customerId,
      resourceId,
      startsAt: '2026-07-04T15:00:00Z',
      endsAt: '2026-07-04T16:00:00Z',
      notes: 'Drain unclog',
    },
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

async function approvePendingSyncAction(tenantId: Action['tenantId']): Promise<Action> {
  const pending = await listPendingActions(tenantId);
  const syncAction = mustBeDefined(pending.find((a) => a.actionType === 'sync_booking_to_fsm'));
  const operator = await createOperator(tenantId, {
    email: `op-sync-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
    role: 'journeyman',
  });
  await decideAction(tenantId, syncAction.id, {
    disposition: 'approved',
    operatorId: operator.id,
  });
  return mustBeDefined(await getActionById(tenantId, syncAction.id));
}

async function manifestStatus(action: Action): Promise<string | null> {
  const result = await getPool().query<{ status: string }>(
    `SELECT status
       FROM operation_manifest
      WHERE op_id = $1
      ORDER BY started_at DESC
      LIMIT 1`,
    [shipOpId(action.id)],
  );
  return result.rows[0]?.status ?? null;
}

describe('shipOutboundActions — FSM booking sync is governed (GAP-F-003)', () => {
  it('proposes a sync_booking_to_fsm action when a booking is created (no fire-and-forget)', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id as never);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'fsm1@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');

    const fsm = new StubFsm();
    // First cycle ships the book_appointment, which proposes the
    // fsm-sync. In the test env phase is 1, so the fsm-sync action lands
    // PENDING (every action queues) — NOT auto-executed. This proves the
    // sync is governed, not a fire-and-forget side effect of createBooking.
    await shipBooking(tenant.id as never, customer.customerId, resource.id);
    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });

    // No HCP mutation happened yet — the sync is queued for review.
    expect(fsm.createCustomerCalls).toHaveLength(0);
    expect(fsm.createJobCalls).toHaveLength(0);

    const pending = await listPendingActions(tenant.id);
    const syncAction = pending.find((a) => a.actionType === 'sync_booking_to_fsm');
    expect(syncAction).toBeDefined();
    expect(syncAction?.disposition).toBe('pending');
    expect(syncAction?.reviewClass).toBe('routine');
    expect(syncAction?.payload).toMatchObject({ fsmProvider: 'housecallpro' });
  });

  it('does NOT propose a sync action when the tenant has no HCP connection', async () => {
    const tenant = await createTestTenant();
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'fsm-none@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');

    await shipBooking(tenant.id as never, customer.customerId, resource.id);
    await shipOutboundActions({ emailSender: new StubSender() });

    const pending = await listPendingActions(tenant.id);
    expect(pending.find((a) => a.actionType === 'sync_booking_to_fsm')).toBeUndefined();
  });

  it('dedupes concurrent sync proposals for the same booking', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id as never);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'fsm-dedupe@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    await shipBooking(tenant.id as never, customer.customerId, resource.id);
    await shipOutboundActions({ emailSender: new StubSender() });

    const pending = await listPendingActions(tenant.id);
    const initial = mustBeDefined(pending.find((a) => a.actionType === 'sync_booking_to_fsm'));
    const bookingId = String((initial.payload as { bookingId: string }).bookingId);
    const booking = {
      id: bookingId,
      tenantId: tenant.id,
      customerId: customer.customerId,
      resourceId: resource.id,
      scheduledFrom: new Date('2026-07-04T15:00:00Z'),
      scheduledUntil: new Date('2026-07-04T16:00:00Z'),
      status: 'scheduled' as const,
      supplies: [],
      notes: 'Drain unclog',
    };

    const [first, second] = await Promise.all([
      proposeFsmSyncAction({ tenantId: tenant.id, booking, correlationId: booking.id }),
      proposeFsmSyncAction({ tenantId: tenant.id, booking, correlationId: booking.id }),
    ]);

    expect(first?.id).toBe(initial.id);
    expect(second?.id).toBe(initial.id);
    const after = await listPendingActions(tenant.id);
    expect(after.filter((a) => a.actionType === 'sync_booking_to_fsm')).toHaveLength(1);
  });

  it('runs HCP createCustomer + createJob ONLY through the shipper, with preflight + manifest + audit', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id as never);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'fsm2@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');

    // Ship the booking → proposes the (pending) fsm-sync action.
    const fsm = new StubFsm();
    await shipBooking(tenant.id as never, customer.customerId, resource.id);
    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });

    // Still no external mutation while it's pending.
    expect(fsm.createCustomerCalls).toHaveLength(0);

    // Operator approves the sync action.
    const pending = await listPendingActions(tenant.id);
    const syncAction = mustBeDefined(pending.find((a) => a.actionType === 'sync_booking_to_fsm'));
    const operator = await createOperator(tenant.id, {
      email: `op-sync-${Math.random().toString(36).slice(2, 8)}@example.com`,
      displayName: 'Op',
      role: 'journeyman',
    });
    await decideAction(tenant.id, syncAction.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    // Ship the approved sync action → NOW the HCP mutations run.
    const result = await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });

    // External mutations happened exactly once each, through the shipper.
    expect(fsm.createCustomerCalls).toHaveLength(1);
    expect(fsm.createJobCalls).toHaveLength(1);
    // The capability gate let the credential we provisioned through.
    expect(fsm.createCustomerCalls[0]?.auth).toMatchObject({
      mode: 'api_key',
      apiKey: 'hcp-test-key',
    });

    // Action marked shipped with the FSM job id as external_send_id.
    const stored = mustBeDefined(await getActionById(tenant.id, syncAction.id));
    expect(stored.shippedAt).toBeInstanceOf(Date);
    expect(stored.externalSendId).toBe('fsm-job-1');
    expect(result.errors.find((e) => e.actionId === syncAction.id)).toBeUndefined();

    // The fsm_jobs correlation row was written (audit/projection).
    const jobLink = mustBeDefined(
      await findFsmJobByVendorId(tenant.id, { fsmProvider: 'housecallpro', fsmJobId: 'fsm-job-1' }),
    );
    expect(jobLink.syncStatus).toBe('synced');

    // The shipped action emitted an action_shipped audit event.
    const shipped = await listEvents(tenant.id, { eventType: 'action_shipped' });
    expect(shipped.some((e) => e.payload.action_id === syncAction.id)).toBe(true);

    // Idempotency (GAP-F-006): a second cycle does NOT re-call HCP.
    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });
    expect(fsm.createCustomerCalls).toHaveLength(1);
    expect(fsm.createJobCalls).toHaveLength(1);
  });

  it('quarantines after HCP customer creation when the local customer link fails', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id as never);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'fsm-link-customer@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const fsm = new StubFsm();

    await shipBooking(tenant.id as never, customer.customerId, resource.id);
    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });
    const syncAction = await approvePendingSyncAction(tenant.id);

    __test_failNextLinkCustomerToFsm(new Error('simulated customer-link write failure'));
    const first = await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });

    expect(fsm.createCustomerCalls).toHaveLength(1);
    expect(fsm.createJobCalls).toHaveLength(0);
    expect(first.quarantined).toBe(1);
    const stored = mustBeDefined(await getActionById(tenant.id, syncAction.id));
    expect(stored.disposition).toBe('unknown_outcome');
    expect(manifestStatus(syncAction)).resolves.toBe('quarantined');
    expect(stored.rationale).toMatchObject({
      unknown_outcome_reason: expect.stringContaining('HCP customer fsm-cust-1 created'),
    });

    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });
    expect(fsm.createCustomerCalls).toHaveLength(1);
    expect(fsm.createJobCalls).toHaveLength(0);
  });

  it('quarantines after HCP job creation when the local job link fails', async () => {
    const tenant = await createTestTenant();
    await connectHcp(tenant.id as never);
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'fsm-link-job@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');
    const fsm = new StubFsm();

    await shipBooking(tenant.id as never, customer.customerId, resource.id);
    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });
    const syncAction = await approvePendingSyncAction(tenant.id);

    __test_failNextLinkJobToFsm(new Error('simulated job-link write failure'));
    const first = await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });

    expect(fsm.createCustomerCalls).toHaveLength(1);
    expect(fsm.createJobCalls).toHaveLength(1);
    expect(first.quarantined).toBe(1);
    const stored = mustBeDefined(await getActionById(tenant.id, syncAction.id));
    expect(stored.disposition).toBe('unknown_outcome');
    expect(manifestStatus(syncAction)).resolves.toBe('quarantined');
    expect(stored.rationale).toMatchObject({
      unknown_outcome_reason: expect.stringContaining('HCP job fsm-job-1 created'),
    });

    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });
    expect(fsm.createCustomerCalls).toHaveLength(1);
    expect(fsm.createJobCalls).toHaveLength(1);
  });

  it('REJECTS the sync at ship time when the HCP api_key capability is missing', async () => {
    const tenant = await createTestTenant();
    // Connect HCP but DO NOT store the api_key credential — the
    // capability gate must block the vendor call.
    await upsertFsmConnection(tenant.id, { fsmProvider: 'housecallpro', authMode: 'api_key' });
    const customer = await findOrCreateCustomerByEmail(tenant.id, 'fsm3@cust.example');
    const resource = await createResource(tenant.id, 'Truck 1', 'vehicle');

    const fsm = new StubFsm();
    await shipBooking(tenant.id as never, customer.customerId, resource.id);
    // Propose the sync; with no api_key the preflight DENIES, so the
    // sync action is created already 'rejected' — never reaching pending.
    await shipOutboundActions({ emailSender: new StubSender(), fsmProvider: fsm });

    const pending = await listPendingActions(tenant.id);
    expect(pending.find((a) => a.actionType === 'sync_booking_to_fsm')).toBeUndefined();
    // And no HCP mutation occurred.
    expect(fsm.createCustomerCalls).toHaveLength(0);
    expect(fsm.createJobCalls).toHaveLength(0);
  });
});
