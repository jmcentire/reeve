// Consolidated fail-closed invariant suite (GAP-F-015).
//
// The containment spine's whole value is that when something is wrong —
// a credential was revoked, the policy store is down, a policy is
// malformed, a tenant tries to write across the isolation boundary, the
// audit chain was tampered — the system DENIES (queue/reject) rather than
// proceeding. This suite pins the cross-cutting fail-closed invariants in
// ONE place so a future refactor that quietly flips one to fail-open trips
// a red test.
//
// It does NOT duplicate the invariant tests that already exist; it
// references them and adds the gaps the P0 audit (GAP-F-015) called out:
//
//   Already covered elsewhere (referenced, not duplicated):
//     - FORCE-RLS on fsm_* + cross-tenant read/write blocked
//         → tests/integration/persistence/fsm-rls.test.ts,
//           tests/integration/persistence/rls.test.ts,
//           tests/integration/persistence/rls-meta-guard.test.ts
//     - events append-only (no UPDATE/DELETE on the app role)
//         → tests/integration/persistence/event-immutability.test.ts,
//           tests/integration/persistence/events-append-only-grant.test.ts
//     - operation_manifest idempotency / no double-ship on retry/crash
//         → tests/integration/jobs/outbound-action-idempotency.test.ts,
//           tests/integration/jobs/ship-reconcile.test.ts
//     - system_mode load-bearing (degraded mode removes auto-ship authority)
//         → tests/integration/observability/system-mode-load-bearing.test.ts
//     - chain-tamper detection (payload mutation / forged insert / fork)
//         → tests/integration/jobs/verify-event-chains.test.ts
//     - ship-time capability + decision gate (F-001/F-002)
//         → tests/integration/jobs/outbound-action.test.ts
//
//   Added here:
//     (a) a forged / non-approved action never reaches a stub adapter
//         except through the shipper gate chain (complements the F-010
//         dependency-cruiser boundary that forbids agents→adapters)
//     (b) policy store unreachable → no ship, distinguishable disposition;
//         AND malformed / unknown-key policy → queued (fail-closed), with a
//         distinct security.policy_unavailable receipt (F-013/F-021)
//     (c) restore-drill: insert chained events, dump + restore into a fresh
//         tenant chain, verifyEventChain reports the restored chain intact
//     (d) the remaining cross-cutting receipts each get a test: a revoked
//         capability emits security.capability_denied (no ship), and a
//         DB-level cross-tenant write emits security.tenant_isolation_violation

import { afterAll, describe, expect, it, vi } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../src/adapters/email/tenant-sender-interface.js';
import {
  CAPABILITY_DENIED_EVENT,
  POLICY_UNAVAILABLE_EVENT,
} from '../../src/domain/security-events.js';
import { shipOutboundActions } from '../../src/jobs/outbound-action.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
} from '../../src/persistence/actions.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { verifyEventChain } from '../../src/persistence/event-chain.js';
import { appendEvent, listEvents } from '../../src/persistence/events.js';
import { createOperator } from '../../src/persistence/operators.js';
import { withTenant } from '../../src/persistence/tenant-context.js';
import * as tenantPolicies from '../../src/persistence/tenant-policies.js';
import { applyTenantPolicy } from '../../src/persistence/tenant-policies.js';
import { listTickets } from '../../src/persistence/tickets.js';
import type {
  PreflightArgs,
  PutCredentialArgs,
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from '../../src/signet/interface.js';
import { getSignet } from '../../src/signet/stub.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { expectWithinWindow } from '../_helpers/time.js';
import {
  closeAllPools,
  createTestTenant,
  linkedConversationFor,
  registerTestHooks,
  withPrivilegedClient,
} from './_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

// ── Stub email sender that records every send. The whole suite asserts on
// whether the adapter was (or was NOT) touched. ───────────────────────────
class RecordingSender implements TenantEmailSender {
  readonly vendor = 'google';
  sends: TenantOutboundEmail[] = [];
  private n = 0;
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push(args.message);
    this.n += 1;
    return { externalId: `gmail-${this.n}`, externalThreadId: `thr-${this.n}` };
  }
}

class DenyAllSignet implements SignetClient {
  async preflight(_args: PreflightArgs): Promise<SignetPreflight> {
    return { allowed: false, reason: 'missing capability: google/oauth_access_token' };
  }
  async put(_args: PutCredentialArgs): Promise<void> {}
  async get(): Promise<VaultCredential | null> {
    return null;
  }
  async delete(): Promise<void> {}
  async list(): Promise<readonly VaultCredential[]> {
    return [];
  }
}

async function provisionEmailCapability(tenantId: never): Promise<void> {
  await getSignet().put({
    tenantId,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'ya29.test-token',
  });
}

// An action approved through the real decideAction path (operator gate).
async function approvedEmailAction(tenantId: never): Promise<Action> {
  await provisionEmailCapability(tenantId);
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random().toString(36).slice(2, 7)}@example.com`,
    displayName: 'Op',
  });
  // SEQ7 fail-closed: link the action to the customer whose address it targets
  // so the "ships after the gate chain" tests reach the vendor.
  const conversationId = await linkedConversationFor(tenantId, 'c@example.com');
  const action = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    conversationId: conversationId as never,
    payload: { to: 'c@example.com', subject: 'Hi', body: 'Hello.' },
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

// ── (a) Forged / non-approved actions never reach the adapter ─────────────
//
// The dependency-cruiser boundary (GAP-F-010, agents-no-adapters) statically
// guarantees no agent can call a vendor directly; the runtime complement is
// that the SHIPPER only dispatches an action that passed the gate chain, and
// the gate chain only runs on a shippable disposition. So a pending or
// rejected action — one that never went through operator approval — must
// never produce an external send.
describe('GAP-F-015 (a): non-approved actions never reach the adapter except through the shipper', () => {
  it('does not ship a PENDING action (no human approval) — adapter untouched', async () => {
    const tenant = await createTestTenant();
    await provisionEmailCapability(tenant.id as never);
    // Created but never decided: disposition stays 'pending'.
    await createAction(tenant.id as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'c@example.com', subject: 'Hi', body: 'Hello.' },
    });
    const sender = new RecordingSender();
    const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
    expect(sender.sends).toHaveLength(0);
    // listShippableActions filters to approved/edited/shipped_auto, so the
    // pending action is never even considered.
    expect(result.shipped).toBe(0);
  });

  it('does not ship a REJECTED action — adapter untouched', async () => {
    const tenant = await createTestTenant();
    await provisionEmailCapability(tenant.id as never);
    const operator = await createOperator(tenant.id as never, {
      email: 'op@example.com',
      displayName: 'Op',
    });
    const action = await createAction(tenant.id as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'c@example.com', subject: 'Hi', body: 'Hello.' },
    });
    await decideAction(tenant.id as never, action.id, {
      disposition: 'rejected',
      operatorId: operator.id,
    });
    const sender = new RecordingSender();
    await shipOutboundActions({ emailSender: sender, limit: 500 });
    expect(sender.sends).toHaveLength(0);
  });

  it('ships an APPROVED action only after the gate chain — proving the shipper is the one path', async () => {
    const tenant = await createTestTenant();
    await approvedEmailAction(tenant.id as never);
    const sender = new RecordingSender();
    const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
    // The same action that was pending/rejected above DOES ship once it
    // passes operator approval + the gate chain — confirming the adapter is
    // reachable solely through the shipper, never around it.
    expect(result.shipped).toBeGreaterThanOrEqual(1);
    expect(sender.sends.length).toBeGreaterThanOrEqual(1);
  });
});

// ── (b) Policy store unavailable + malformed/unknown policy fail closed ───
describe('GAP-F-015 (b): policy store unavailable / malformed policy fails closed (F-013/F-021)', () => {
  it('policy STORE UNREACHABLE → action does NOT ship and gets a distinguishable disposition + receipt', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id as never);
    const beforeShip = Date.now();

    // Simulate the policy store being unreadable at ship time. The shipper
    // calls checkPolicies → listTenantPolicies; make that throw.
    const spy = vi
      .spyOn(tenantPolicies, 'listTenantPolicies')
      .mockRejectedValue(new Error('policy store unreachable (simulated)'));
    try {
      const sender = new RecordingSender();
      const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
      // F-021: the vendor was NEVER called — the verdict was unavailable.
      expect(sender.sends).toHaveLength(0);
      expect(result.shipped).toBe(0);
      // Distinguishable disposition: a human-approved action is HELD (still
      // approved, un-shipped), NOT marked failed and NOT shipped.
      const after = mustBeDefined(await getActionById(tenant.id as never, action.id));
      expect(after.shippedAt).toBeNull();
      expect(after.disposition).toBe('approved');
      // F-016: a distinct policy_unavailable receipt was emitted.
      const events = await listEvents(tenant.id, { eventType: POLICY_UNAVAILABLE_EVENT });
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events[0]?.payload.reason_code).toBe('policy_store_read_failed');
      const leaseUntil = await readShipLeaseUntil(tenant.id, action.id);
      expect(leaseUntil).toBeInstanceOf(Date);
      // Proof of tests/_helpers/time.ts (plan 04, Phase 0): the lease lands in
      // the (beforeShip+45s, beforeShip+90s) window — center 67.5s, tol 22.5s.
      // Same strict-open window as before, expressed once instead of twice.
      expectWithinWindow(mustBeDefined(leaseUntil), beforeShip + 67_500, 22_500);
    } finally {
      spy.mockRestore();
    }
  });

  it('UNKNOWN-key enabled policy → action queues (not shipped), receipt reason unknown_policy_key', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id as never);

    // Write an enabled policy with a key this build has no rule for. Use the
    // privileged client so we bypass the F-013 write-time guard and simulate
    // a row that predates it (or a forward-compat policy on the wire).
    await withPrivilegedClient(async (client) => {
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await client.query(
        `INSERT INTO tenant_policies (tenant_id, key, value, set_at)
         VALUES ($1, 'totally_unknown_policy', '{"enabled": true}'::jsonb, now())`,
        [tenant.id],
      );
    });

    const sender = new RecordingSender();
    const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
    expect(sender.sends).toHaveLength(0);
    expect(result.shipped).toBe(0);
    const after = mustBeDefined(await getActionById(tenant.id as never, action.id));
    expect(after.shippedAt).toBeNull();
    const events = await listEvents(tenant.id, { eventType: POLICY_UNAVAILABLE_EVENT });
    expect(events.some((e) => e.payload.reason_code === 'unknown_policy_key')).toBe(true);
    const tickets = await listTickets(tenant.id);
    expect(
      tickets.some((t) => t.actionId === action.id && t.title.includes('Policy check blocked')),
    ).toBe(true);
  });

  it.each([
    ['null', `'null'::jsonb`],
    ['scalar', `'42'::jsonb`],
  ])(
    'a %s policy value → action holds with malformed_policy_value receipt and remediation ticket',
    async (_label, valueSql) => {
      const tenant = await createTestTenant();
      const action = await approvedEmailAction(tenant.id as never);
      const beforeShip = Date.now();

      await withPrivilegedClient(async (client) => {
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
        await client.query(
          `INSERT INTO tenant_policies (tenant_id, key, value, set_at)
           VALUES ($1, 'no_sundays', ${valueSql}, now())`,
          [tenant.id],
        );
      });

      const sender = new RecordingSender();
      const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
      expect(sender.sends).toHaveLength(0);
      expect(result.shipped).toBe(0);
      expect(result.skippedPolicyUnavailable).toBeGreaterThanOrEqual(1);

      const after = mustBeDefined(await getActionById(tenant.id as never, action.id));
      expect(after.disposition).toBe('approved');
      expect(after.shippedAt).toBeNull();

      const events = await listEvents(tenant.id, { eventType: POLICY_UNAVAILABLE_EVENT });
      expect(events.some((e) => e.payload.reason_code === 'malformed_policy_value')).toBe(true);

      const tickets = await listTickets(tenant.id);
      const ticket = tickets.find((t) => t.actionId === action.id);
      expect(ticket?.priority).toBe('high');
      expect(ticket?.description).toContain('held fail-closed');
      expect(ticket?.description).toContain('no vendor call was made');
      const leaseUntil = await readShipLeaseUntil(tenant.id, action.id);
      expect(leaseUntil).toBeInstanceOf(Date);
      // Proof of tests/_helpers/time.ts (plan 04, Phase 0): the lease lands in
      // the (beforeShip+45s, beforeShip+90s) window — center 67.5s, tol 22.5s.
      // Same strict-open window as before, expressed once instead of twice.
      expectWithinWindow(mustBeDefined(leaseUntil), beforeShip + 67_500, 22_500);
    },
  );

  it('a DISABLED unknown-key policy is inert — does not block a clean ship', async () => {
    const tenant = await createTestTenant();
    await approvedEmailAction(tenant.id as never);
    await withPrivilegedClient(async (client) => {
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await client.query(
        `INSERT INTO tenant_policies (tenant_id, key, value, set_at)
         VALUES ($1, 'totally_unknown_policy', '{"enabled": false}'::jsonb, now())`,
        [tenant.id],
      );
    });
    const sender = new RecordingSender();
    const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
    // Disabled-by-the-operator unknown policy can't apply; the clean action ships.
    expect(result.shipped).toBeGreaterThanOrEqual(1);
  });

  it('a genuine policy VIOLATION marks the action failed + emits policy_denied with a snapshot hash (distinct from unavailable)', async () => {
    const tenant = await createTestTenant();
    await provisionEmailCapability(tenant.id as never);
    const operator = await createOperator(tenant.id as never, {
      email: `op-${Math.random().toString(36).slice(2, 7)}@example.com`,
      displayName: 'Op',
    });
    // A send_quote below the pricing floor — uses the FIRST-PARTY
    // pricing_min_amount rule, so no rule-registry mutation (which would
    // leak into other tests in the same process).
    await applyTenantPolicy(tenant.id, {
      key: 'pricing_min_amount',
      value: { enabled: true, amountCents: 20000 }, // $200 floor
    });
    const action = await createAction(tenant.id as never, {
      proposedBy: 'receptionist',
      actionType: 'send_quote',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'c@example.com', subject: 'Quote', body: 'Quote', amountCents: 5000 },
    });
    await decideAction(tenant.id as never, action.id, {
      disposition: 'approved',
      operatorId: operator.id,
    });

    const sender = new RecordingSender();
    const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
    expect(sender.sends).toHaveLength(0);
    // A genuine violation FAILS (distinct disposition from unavailable's hold).
    expect(result.failed).toBeGreaterThanOrEqual(1);
    const after = mustBeDefined(await getActionById(tenant.id as never, action.id));
    expect(after.disposition).toBe('failed');
    const events = await listEvents(tenant.id, { eventType: 'security.policy_denied' });
    expect(events.length).toBeGreaterThanOrEqual(1);
    const denied = mustBeDefined(events[0]);
    expect(denied.payload.policy_snapshot_hash).toBeTypeOf('string');
    expect(Array.isArray(denied.payload.policy_violations)).toBe(true);
  });
});

async function readShipLeaseUntil(tenantId: string, actionId: string): Promise<Date | null> {
  return withPrivilegedClient(async (client) => {
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    const result = await client.query<{ readonly ship_lease_until: Date | null }>(
      'SELECT ship_lease_until FROM actions WHERE id = $1',
      [actionId],
    );
    return result.rows[0]?.ship_lease_until ?? null;
  });
}

// ── (c) Restore-drill: events survive a dump + restore, chain intact ──────
describe('GAP-F-015 (c): restore-drill — verifyEventChain intact after dump + restore', () => {
  it('a per-tenant event chain dumped, dropped, and restored verifies clean', async () => {
    const tenant = await createTestTenant('src');
    // Build a multi-link chain.
    await appendEvent(tenant.id, { eventType: 'drill.one', actor: 'test', payload: { n: 1 } });
    await appendEvent(tenant.id, { eventType: 'drill.two', actor: 'test', payload: { n: 2 } });
    await appendEvent(tenant.id, { eventType: 'drill.three', actor: 'test', payload: { n: 3 } });

    const before = await verifyEventChain(tenant.id);
    expect(before.tamperedAtEventId).toBeNull();
    expect(before.chainedEvents).toBeGreaterThanOrEqual(3);

    // "Dump": read every chained column verbatim via a privileged client.
    const dumped = await withPrivilegedClient(async (client) => {
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      const r = await client.query(
        `SELECT id, event_type, actor, correlation_id, payload, occurred_at,
                prev_hash, this_hash, chain_seq
           FROM events WHERE tenant_id = $1 ORDER BY chain_seq ASC`,
        [tenant.id],
      );
      return r.rows;
    });
    expect(dumped.length).toBeGreaterThanOrEqual(3);

    // "Drop + restore": DELETE the tenant's rows, then re-INSERT the exact
    // dumped rows verbatim (same id / prev_hash / this_hash / chain_seq).
    // This is the real restore-from-backup shape: the same audit rows land
    // back in the same table. event ids are GLOBALLY unique (PK on id), so a
    // faithful restore keeps the ids — hence delete-then-reinsert rather
    // than insert-into-a-fresh-tenant. session_replication_role=replica
    // bypasses both the append-only trigger (for the delete) and to write
    // historical rows — exactly what pg_restore / COPY does.
    await withPrivilegedClient(async (client) => {
      await client.query("SET session_replication_role = 'replica'");
      await client.query('DELETE FROM events WHERE tenant_id = $1', [tenant.id]);
      for (const row of dumped) {
        await client.query(
          `INSERT INTO events
             (id, tenant_id, event_type, actor, correlation_id, payload,
              occurred_at, prev_hash, this_hash, chain_seq)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
          [
            row.id,
            tenant.id,
            row.event_type,
            row.actor,
            row.correlation_id,
            JSON.stringify(row.payload),
            row.occurred_at,
            row.prev_hash,
            row.this_hash,
            row.chain_seq,
          ],
        );
      }
      await client.query("SET session_replication_role = 'origin'");
    });

    // The restored chain re-verifies clean: every this_hash recomputes from
    // its (id, prev_hash, payload, ...) and links back to its predecessor.
    const after = await verifyEventChain(tenant.id);
    expect(after.tamperedAtEventId).toBeNull();
    expect(after.tamperedReason).toBeNull();
    expect(after.chainedEvents).toBe(before.chainedEvents);
  });

  it('a TAMPERED restore (payload mutated) is detected — proving the drill is real', async () => {
    const tenant = await createTestTenant('tamper');
    await appendEvent(tenant.id, { eventType: 'drill.a', actor: 'test', payload: { v: 'ok' } });
    await appendEvent(tenant.id, { eventType: 'drill.b', actor: 'test', payload: { v: 'ok' } });

    // Mutate a payload in place (privileged, replica mode to dodge the
    // append-only trigger) WITHOUT recomputing the hash — the canonical
    // tamper. verifyEventChain must flag it.
    await withPrivilegedClient(async (client) => {
      await client.query("SET session_replication_role = 'replica'");
      await client.query(
        `UPDATE events SET payload = '{"v":"TAMPERED"}'::jsonb
           WHERE tenant_id = $1 AND event_type = 'drill.a'`,
        [tenant.id],
      );
      await client.query("SET session_replication_role = 'origin'");
    });

    const result = await verifyEventChain(tenant.id);
    expect(result.tamperedAtEventId).not.toBeNull();
    expect(result.tamperedReason).toBeTruthy();
  });
});

// ── (d) Remaining cross-cutting receipts ──────────────────────────────────
describe('GAP-F-015 (d): each cross-cutting fail-closed receipt is emitted', () => {
  it('a revoked capability emits security.capability_denied and does NOT ship', async () => {
    const tenant = await createTestTenant();
    // Approve through the normal path (the propose-time preflight passes),
    // then ship under a DenyAllSignet so the ship-time gate fires — exactly
    // the revoked-between-approval-and-ship scenario.
    await approvedEmailAction(tenant.id as never);
    const sender = new RecordingSender();
    const result = await shipOutboundActions({
      emailSender: sender,
      signet: new DenyAllSignet(),
      limit: 500,
    });
    expect(sender.sends).toHaveLength(0);
    expect(result.shipped).toBe(0);
    const events = await listEvents(tenant.id, { eventType: CAPABILITY_DENIED_EVENT });
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0]?.payload.reason).toContain('missing capability');
  });

  it('a DB-level cross-tenant write emits security.tenant_isolation_violation', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');

    // Attempt to INSERT a customer for tenant B while in tenant A context.
    // RLS WITH CHECK rejects it (SQLSTATE 42501). withTenant's catch records
    // the tamper-evident receipt under tenant A (the attempting context).
    await expect(
      withTenant(tenantA.id, async (client) =>
        client.query('INSERT INTO customers (tenant_id) VALUES ($1)', [tenantB.id]),
      ),
    ).rejects.toThrow();

    // The receipt is emitted best-effort on a fresh connection; give it a
    // beat then read it back from tenant A's chain.
    const events = await listEvents(tenantA.id, {
      eventType: 'security.tenant_isolation_violation',
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
    const payload = mustBeDefined(events[0]).payload;
    // Load-bearing: the attempting tenant + the SQLSTATE are recorded so the
    // cross-tenant probe is auditable. (attempted_table is best-effort — pg
    // does not always populate err.table for an RLS WITH CHECK rejection;
    // 42501 is the signal that matters.)
    expect(payload.attempted_tenant_id).toBe(tenantA.id);
    expect(typeof payload.sqlstate).toBe('string');
    expect(payload.sqlstate).toBe('42501');
  });
});
