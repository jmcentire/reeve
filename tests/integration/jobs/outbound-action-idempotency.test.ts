// GAP-F-006 / GAP-F-007 — idempotency + crash-boundary tests for the
// outbound shipper. Real Postgres for the actions table AND the
// operation_manifest; stub adapters count vendor calls so we can prove
// "exactly one side effect" under crash and race.
//
// Scenarios:
//   1. Crash boundary — vendor call succeeds then the local commit
//      throws → a re-run yields EXACTLY ONE vendor call.
//   2. Manifest gate — an in_flight manifest row for the action (a prior
//      attempt that called the vendor and crashed before markDone) makes
//      the next tick LOSE THE CLAIM and skip the vendor entirely.
//   3. Double-ship race — two concurrent shipper passes over the same
//      approved action → exactly one vendor call (FOR UPDATE SKIP LOCKED
//      lease + manifest claim).
//   4. Idempotency key present — the deterministic key (= ship:<id>)
//      reaches the email adapter's send args.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { shipOpId, shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  type Action,
  __test_failNextMarkActionShipped,
  createAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { claimAndStart, countByStatus } from '../../../src/persistence/operation-manifest.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { getPool } from '../../../src/persistence/pool.js';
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

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

// An allow-all Signet so the ship-time capability gate never blocks the
// path under test (the gate's own behavior is covered elsewhere).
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

interface CapturedSend {
  readonly tenantId: string;
  readonly message: TenantOutboundEmail;
  readonly idempotencyKey?: string;
}

// Counts vendor calls. The send is recorded BEFORE any optional throw so
// "vendor call happened" is observable even when the caller then fails.
class CountingSender implements TenantEmailSender {
  readonly vendor = 'google';
  readonly sends: CapturedSend[] = [];
  // Set to throw AFTER recording the send — simulates "the side effect
  // happened but the local commit then failed."
  throwAfterSend = false;
  private idCounter = 0;

  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
    idempotencyKey?: string;
  }): Promise<TenantOutboundResult> {
    this.sends.push({
      tenantId: args.tenantId,
      message: args.message,
      ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
    });
    this.idCounter += 1;
    if (this.throwAfterSend) {
      // The vendor side effect is done; the local commit now blows up.
      throw new Error('simulated local-commit failure after vendor send');
    }
    return {
      externalId: `gmail-msg-${this.idCounter}`,
      externalThreadId: `gmail-thr-${this.idCounter}`,
    };
  }

  callsFor(tenantId: string): readonly CapturedSend[] {
    return this.sends.filter((s) => s.tenantId === tenantId);
  }
}

async function approvedEmailAction(
  tenantId: Action['tenantId'],
  payload: Record<string, unknown> = {
    to: 'cust@example.com',
    subject: 'Re: hi',
    body: 'reply body',
  },
): Promise<Action> {
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random().toString(36).slice(2, 7)}@example.com`,
    displayName: 'Op',
  });
  // SEQ7 fail-closed: link the action to the customer whose address it targets.
  const to = payload.to;
  const linkage =
    typeof to === 'string' && to.includes('@')
      ? { conversationId: (await linkedConversationFor(tenantId, to)) as never }
      : {};
  const action = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.8,
    payload,
    ...linkage,
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

async function manifestFor(action: Action): Promise<{
  readonly status: string;
  readonly dispatchAttemptedAt: Date | null;
} | null> {
  const result = await getPool().query<{
    status: string;
    dispatch_attempted_at: Date | null;
  }>(
    `SELECT status, dispatch_attempted_at
       FROM operation_manifest
      WHERE op_id = $1
      ORDER BY started_at DESC
      LIMIT 1`,
    [shipOpId(action.id)],
  );
  const row = result.rows[0];
  return row ? { status: row.status, dispatchAttemptedAt: row.dispatch_attempted_at } : null;
}

describe('outbound shipper idempotency + crash boundary (GAP-F-006/F-007)', () => {
  it('threads a deterministic idempotency key (= ship:<id>) to the adapter', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);

    const sender = new CountingSender();
    await shipOutboundActions({ emailSender: sender, signet: allowAll });

    const ours = sender.callsFor(tenant.id);
    expect(ours).toHaveLength(1);
    expect(ours[0]?.idempotencyKey).toBe(shipOpId(action.id));
  });

  it('pre-dispatch validation failure stays failed and never writes dispatch_attempted_at', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id, { to: 'cust@example.com' });
    const sender = new CountingSender();

    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    expect(sender.callsFor(tenant.id)).toHaveLength(0);
    expect(result.failed).toBeGreaterThanOrEqual(1);
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('failed');
    expect((await manifestFor(action))?.status).toBe('failed');
    expect((await manifestFor(action))?.dispatchAttemptedAt).toBeNull();
  });

  it('ambiguous vendor failure after send quarantines and never re-runs', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);

    // First pass: vendor send happens, then the adapter throws before
    // returning a result. The side effect may have happened, so this is
    // unknown_outcome rather than failed.
    const sender = new CountingSender();
    sender.throwAfterSend = true;
    const first = await shipOutboundActions({ emailSender: sender, signet: allowAll });
    expect(sender.callsFor(tenant.id)).toHaveLength(1);
    expect(first.quarantined).toBe(1);

    const afterFirst = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(afterFirst.disposition).toBe('unknown_outcome');
    expect(afterFirst.shippedAt).toBeNull();
    expect(await manifestFor(action)).toMatchObject({
      status: 'quarantined',
    });
    expect((await manifestFor(action))?.dispatchAttemptedAt).not.toBeNull();

    // Second pass: the action is terminal ('unknown_outcome'), so the shipper does
    // NOT pick it up again — no second vendor call. Total stays one.
    sender.throwAfterSend = false;
    await shipOutboundActions({ emailSender: sender, signet: allowAll });
    expect(sender.callsFor(tenant.id)).toHaveLength(1);
  });

  it('vendor success then local markActionShipped failure quarantines and keeps the manifest claim blocked', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    const sender = new CountingSender();

    // The vendor returns successfully, then the local write that would
    // record shipped_at/external_send_id fails.
    __test_failNextMarkActionShipped(new Error('simulated markActionShipped DB failure'));
    const first = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    expect(sender.callsFor(tenant.id)).toHaveLength(1);
    expect(first.quarantined).toBe(1);
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('unknown_outcome');
    expect(stored.shippedAt).toBeNull();
    const manifest = await manifestFor(action);
    expect(manifest?.status).toBe('quarantined');
    expect(manifest?.dispatchAttemptedAt).not.toBeNull();
    expect(await countByStatus('quarantined')).toBeGreaterThanOrEqual(1);

    // The active quarantined row still blocks a fresh claim even if a
    // caller tried to bypass the action-listing filter.
    const freshClaim = await claimAndStart({
      instanceId: 'second-instance',
      opId: shipOpId(action.id),
      opKind: 'reeve.outbound.action.ship',
      payload: { actionId: action.id, actionType: action.actionType, tenantId: tenant.id },
      tenantId: tenant.id,
    });
    expect(freshClaim).toBeNull();

    await shipOutboundActions({ emailSender: sender, signet: allowAll });
    expect(sender.callsFor(tenant.id)).toHaveLength(1);
  });

  it('manifest gate: an in_flight ship op (prior crashed attempt) makes the next tick lose the claim and skip the vendor', async () => {
    // Model a true process-crash: a prior attempt called the vendor and
    // died before markDone, leaving the action approved+unshipped AND an
    // in_flight manifest row keyed on ship:<id>. The next tick MUST NOT
    // re-call the vendor — the manifest claim is lost.
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);

    // The stranded in_flight row from the "crashed" attempt.
    const claimed = await claimAndStart({
      instanceId: 'crashed-instance',
      opId: shipOpId(action.id),
      opKind: 'reeve.outbound.action.ship',
      payload: { actionId: action.id, actionType: action.actionType },
      tenantId: tenant.id,
    });
    expect(claimed).not.toBeNull();

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    // Zero vendor calls — the claim was lost to the in_flight row.
    expect(sender.callsFor(tenant.id)).toHaveLength(0);
    expect(result.skippedClaimLost).toBeGreaterThanOrEqual(1);

    // The action is untouched (still approved, unshipped) — NOT marked
    // failed, because a lost claim is not a failure.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('approved');
    expect(stored.shippedAt).toBeNull();
  });

  it('double-ship race: two concurrent shipper passes ship the same action exactly once', async () => {
    const tenant = await createTestTenant();
    await approvedEmailAction(tenant.id);

    const sender = new CountingSender();
    // Fire two passes concurrently. The FOR UPDATE SKIP LOCKED lease lets
    // at most one pass claim the row; the manifest claim is the backstop.
    // Either way the vendor is called exactly once.
    const [a, b] = await Promise.all([
      shipOutboundActions({ emailSender: sender, signet: allowAll }),
      shipOutboundActions({ emailSender: sender, signet: allowAll }),
    ]);

    expect(sender.callsFor(tenant.id)).toHaveLength(1);
    // Exactly one pass shipped it; combined shipped count is one.
    expect(a.shipped + b.shipped).toBe(1);
  });
});
