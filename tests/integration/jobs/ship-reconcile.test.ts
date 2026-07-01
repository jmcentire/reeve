// GAP-F-014 — the reconciler drains a stranded in_flight ship and the
// upgraded recovery (check_then_retry) completes or re-ships
// IDEMPOTENTLY. Real Postgres for actions + operation_manifest; a
// counting sender proves "no second vendor side effect".
//
// Scenarios:
//   1. Stranded in_flight ship, action UN-shipped (crash before any
//      commit) → probe returns 'not_started' → reconciler re-ships
//      EXACTLY ONCE → action marked shipped, manifest done.
//   2. Stranded in_flight ship, action ALREADY shipped (crash after the
//      commit) → probe returns 'done' → reconciler marks done WITHOUT
//      re-sending (zero vendor calls — no double-send).
//   3. Without the reconciler wired, a 'not_started' ship cannot re-ship
//      (no injected sender) → marked failed, never double-sends.
//   4. Current system-mode gates still apply during reconcile; a deferred
//      human-approved ship remains retryable instead of being failed.

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { UNSUPPORTED_ACTION_TYPE_EVENT } from '../../../src/domain/security-events.js';
import {
  OUTBOUND_SHIP_OP_KIND,
  __test_resetOutboundShipOpRegistration,
  probeShipRecovery,
  registerOutboundShipOpKind,
  registerOutboundShipReconciler,
  shipOpId,
} from '../../../src/jobs/outbound-action.js';
import { reconcileStaleOperations } from '../../../src/observability/operations/index.js';
import { __test_clearOperationRegistry } from '../../../src/observability/operations/registry.js';
import { __test_clearSystemModeCache } from '../../../src/observability/stack-health/index.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
  markActionShipped,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import {
  claimAndStart,
  countByStatus,
  markDispatchAttempted,
} from '../../../src/persistence/operation-manifest.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { getPool } from '../../../src/persistence/pool.js';
import { writeSystemMode } from '../../../src/persistence/stack-health.js';
import type {
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from '../../../src/signet/interface.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  linkedConversationFor,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

const allowAll: SignetClient = {
  async preflight(): Promise<SignetPreflight> {
    return { allowed: true };
  },
  async put(): Promise<void> {},
  async get(): Promise<VaultCredential | null> {
    return null;
  },
  async delete(): Promise<void> {},
  async list(): Promise<readonly VaultCredential[]> {
    return [];
  },
};

class CountingSender implements TenantEmailSender {
  readonly vendor = 'google';
  readonly sends: Array<{ tenantId: string; idempotencyKey?: string }> = [];
  private n = 0;
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
    idempotencyKey?: string;
  }): Promise<TenantOutboundResult> {
    this.sends.push({
      tenantId: args.tenantId,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    });
    this.n += 1;
    return { externalId: `gmail-${this.n}`, externalThreadId: `thr-${this.n}` };
  }
  callsFor(tenantId: string): number {
    return this.sends.filter((s) => s.tenantId === tenantId).length;
  }
}

async function approvedEmailAction(tenantId: Action['tenantId']): Promise<Action> {
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
  });
  // send_email_reply actions carry customer linkage in production (the
  // receptionist replies to a known customer); the ship-time recipient guard
  // (SEQ7) fail-closes without it. Link the action to the customer on record
  // for the reply address so the reconciler can re-ship it.
  const conversationId = await linkedConversationFor(tenantId, 'cust@example.com');
  const action = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    payload: { to: 'cust@example.com', subject: 'Re: hi', body: 'reply' },
    conversationId: conversationId as NonNullable<Action['conversationId']>,
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

async function approvedUnhandledAction(tenantId: Action['tenantId']): Promise<Action> {
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Op',
  });
  const action = await createAction(tenantId, {
    proposedBy: 'collections',
    actionType: 'issue_refund',
    reviewClass: 'sensitive',
    confidence: 0.9,
    payload: { amountCents: 100, customerId: 'fake' },
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

// Seed a stranded in_flight ship row owned by a dead instance, with the
// updated_at backdated so the reconciler's olderThanMs filter picks it up.
async function strandShip(
  action: Action,
  opts?: { readonly dispatchAttempted?: boolean },
): Promise<void> {
  const claimed = await claimAndStart({
    instanceId: 'crashed-instance',
    opId: shipOpId(action.id),
    opKind: OUTBOUND_SHIP_OP_KIND,
    payload: {
      actionId: action.id,
      actionType: action.actionType,
      tenantId: action.tenantId,
    },
    tenantId: action.tenantId,
  });
  expect(claimed).not.toBeNull();
  if (opts?.dispatchAttempted) {
    await markDispatchAttempted(shipOpId(action.id), 'crashed-instance');
  }
  // Backdate so olderThanMs=0 isn't even needed, but make it deterministic.
  await getPool().query(
    "UPDATE operation_manifest SET updated_at = now() - interval '600 seconds' WHERE op_id = $1",
    [shipOpId(action.id)],
  );
}

async function backdateShipManifest(action: Action): Promise<void> {
  await getPool().query(
    "UPDATE operation_manifest SET updated_at = now() - interval '600 seconds' WHERE op_id = $1",
    [shipOpId(action.id)],
  );
}

beforeEach(async () => {
  __test_clearOperationRegistry();
  __test_resetOutboundShipOpRegistration();
  registerOutboundShipOpKind();
  // The reconcile re-ship runs the full decision gate, which reads
  // getSystemMode(). Seed a fresh 'safe' singleton so a stale/missing mode
  // doesn't reject the re-ship under test (in production the reconciler
  // runs against a live system_mode).
  await writeSystemMode({ mode: 'safe', stackState: {}, derivedBy: 'test-reset' });
  __test_clearSystemModeCache();
});

afterEach(() => {
  __test_resetOutboundShipOpRegistration();
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('GAP-F-014 — ship recovery probe (check_then_retry)', () => {
  it("returns 'not_started' for an approved, un-shipped action", async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    const outcome = await probeShipRecovery({
      actionId: action.id,
      tenantId: tenant.id,
      actionType: action.actionType,
    });
    expect(outcome).toBe('not_started');
  });

  it("returns 'done' for an already-shipped action", async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await markActionShipped(tenant.id, action.id, 'gmail-external-1');
    const outcome = await probeShipRecovery({
      actionId: action.id,
      tenantId: tenant.id,
      actionType: action.actionType,
    });
    expect(outcome).toBe('done');
  });

  it("returns 'unknown' for a malformed payload (missing tenantId)", async () => {
    const outcome = await probeShipRecovery({ actionId: 'x', actionType: 'send_email_reply' });
    expect(outcome).toBe('unknown');
  });
});

describe('GAP-F-014 — reconciler drains a stranded in_flight ship', () => {
  it('re-ships exactly once for an un-shipped action (idempotent: one vendor call)', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await strandShip(action);

    const sender = new CountingSender();
    registerOutboundShipReconciler({ emailSender: sender, signet: allowAll });

    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });

    const ours = reports.find((r) => r.opId === shipOpId(action.id));
    expect(ours?.verdict).toBe('recovered');
    expect(ours?.probeOutcome).toBe('not_started');

    // EXACTLY ONE vendor call — the re-ship — threaded with the SAME
    // deterministic idempotency key.
    expect(sender.callsFor(tenant.id)).toBe(1);
    expect(sender.sends[0]?.idempotencyKey).toBe(shipOpId(action.id));

    // The action committed shipped; the manifest row is done.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).not.toBeNull();
    expect(await countByStatus('done')).toBeGreaterThanOrEqual(1);
  });

  it('marks done WITHOUT re-sending for an already-shipped action (no double-send)', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    // The crash happened AFTER the vendor call + local commit: the action
    // is already shipped, but the manifest row was left in_flight.
    await markActionShipped(tenant.id, action.id, 'gmail-external-prior');
    await strandShip(action);

    const sender = new CountingSender();
    registerOutboundShipReconciler({ emailSender: sender, signet: allowAll });

    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const ours = reports.find((r) => r.opId === shipOpId(action.id));
    expect(ours?.verdict).toBe('recovered');
    expect(ours?.probeOutcome).toBe('done');

    // ZERO vendor calls — the probe saw the side effect already landed.
    expect(sender.callsFor(tenant.id)).toBe(0);
    expect(await countByStatus('done')).toBeGreaterThanOrEqual(1);
  });

  it('fails (does not re-ship) when the reconciler is not wired', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await strandShip(action);

    // No registerOutboundShipReconciler call — execute() refuses.
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const ours = reports.find((r) => r.opId === shipOpId(action.id));
    expect(ours?.verdict).toBe('failed');

    // Action never shipped — no double-send risk.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.shippedAt).toBeNull();
  });

  it('fails a stranded unsupported action instead of marking the manifest done', async () => {
    const tenant = await createTestTenant();
    const action = await approvedUnhandledAction(tenant.id);
    await strandShip(action);

    const sender = new CountingSender();
    registerOutboundShipReconciler({ emailSender: sender, signet: allowAll });

    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const ours = reports.find((r) => r.opId === shipOpId(action.id));
    expect(ours?.verdict).toBe('failed');
    expect(ours?.probeOutcome).toBe('not_started');
    expect(sender.callsFor(tenant.id)).toBe(0);

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect(stored.shippedAt).toBeNull();
    expect(await countByStatus('failed')).toBeGreaterThanOrEqual(1);

    const receipts = await listEvents(tenant.id, { eventType: UNSUPPORTED_ACTION_TYPE_EVENT });
    const oursReceipt = receipts.find((e) => e.payload.action_id === action.id);
    expect(oursReceipt?.payload).toMatchObject({
      action_type: 'issue_refund',
      reason_code: 'no_outbound_handler',
      handler_registered: false,
    });
  });

  it('quarantines a stale row that already recorded dispatch attempted', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await strandShip(action, { dispatchAttempted: true });

    const sender = new CountingSender();
    registerOutboundShipReconciler({ emailSender: sender, signet: allowAll });

    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const ours = reports.find((r) => r.opId === shipOpId(action.id));
    expect(ours?.verdict).toBe('quarantined');
    expect(ours?.probeOutcome).toBe('unknown');
    expect(sender.callsFor(tenant.id)).toBe(0);

    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('unknown_outcome');
    expect(stored.shippedAt).toBeNull();
    expect(await countByStatus('quarantined')).toBeGreaterThanOrEqual(1);
  });

  it('defers a stranded human-approved ship under the current system mode instead of failing it', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await strandShip(action);
    await writeSystemMode({
      mode: 'emergency-readonly',
      stackState: { pg: 'unreachable' },
      derivedBy: 'test-emergency',
    });
    __test_clearSystemModeCache();

    const sender = new CountingSender();
    registerOutboundShipReconciler({ emailSender: sender, signet: allowAll });

    const firstReports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const first = firstReports.find((r) => r.opId === shipOpId(action.id));
    expect(first?.verdict).toBe('retryable');
    expect(first?.probeOutcome).toBe('not_started');
    expect(sender.callsFor(tenant.id)).toBe(0);

    const held = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(held.disposition).toBe('approved');
    expect(held.shippedAt).toBeNull();
    expect(await countByStatus('failed')).toBe(0);

    await writeSystemMode({ mode: 'safe', stackState: {}, derivedBy: 'test-recovered' });
    __test_clearSystemModeCache();
    await backdateShipManifest(action);

    const secondReports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const second = secondReports.find((r) => r.opId === shipOpId(action.id));
    expect(second?.verdict).toBe('recovered');
    expect(sender.callsFor(tenant.id)).toBe(1);

    const shipped = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(shipped.shippedAt).not.toBeNull();
  });
});
