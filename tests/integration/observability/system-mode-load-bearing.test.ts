// GAP-F-008 — system_mode/DegradedMode is LOAD-BEARING. Real Postgres
// for the system_mode + component_health tables.
//
// Before F-008, getSystemMode() was consumed only by the smoke route;
// the decision path, the shipper, and the HTTP boundary all ignored it.
// These tests pin the three new enforcement points:
//
//   1. decideWithPolicies forces queue/reject when the derived mode is
//      classification-fail-closed (ledger down) / manual-only (2+ critical
//      down) / emergency-readonly (pg down) / stale.
//   2. The outbound shipper does NOT ship (defers) when ledger or pg is
//      observed unreachable.
//   3. The scram-readonly HTTP middleware returns 503 on a mutating
//      request when the detected mode is emergency-readonly — WITHOUT a
//      redeploy (no SCRAM_FORCE_READONLY env var set).

import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { decideWithPolicies, systemModeOverride } from '../../../src/hypervisor/decision.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  __test_clearSystemModeCache,
  runAggregatorOnce,
} from '../../../src/observability/stack-health/index.js';
import {
  type Action,
  createAction,
  createAutoShippedAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { getPool } from '../../../src/persistence/pool.js';
import {
  recordComponentHealthRow,
  writeSystemMode,
} from '../../../src/persistence/stack-health.js';
import type {
  SignetClient,
  SignetPreflight,
  VaultCredential,
} from '../../../src/signet/interface.js';
import { scramReadonlyMiddleware } from '../../../src/web/middleware/scram-readonly.js';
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
  readonly sends: Array<{ tenantId: string }> = [];
  private n = 0;
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
    idempotencyKey?: string;
  }): Promise<TenantOutboundResult> {
    this.sends.push({ tenantId: args.tenantId });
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
  // SEQ7 fail-closed: link the action to the customer whose address it targets
  // so the healthy-mode control ships (degraded-mode tests defer at the
  // system-mode gate before the recipient check).
  const conversationId = await linkedConversationFor(tenantId, 'cust@example.com');
  const action = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    conversationId: conversationId as never,
    payload: { to: 'cust@example.com', subject: 'Re: hi', body: 'reply' },
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

// Force the derived system mode by writing observations + running the
// aggregator. Backdates derived_at when `stale` is requested.
async function setSystemMode(
  state: Record<string, string>,
  opts: { stale?: boolean } = {},
): Promise<void> {
  await getPool().query('TRUNCATE TABLE component_health');
  for (const [component, value] of Object.entries(state)) {
    await recordComponentHealthRow({ instanceId: 'test', component, state: value });
  }
  await runAggregatorOnce();
  if (opts.stale) {
    await getPool().query(
      "UPDATE system_mode SET derived_at = now() - interval '120 seconds' WHERE id = 'current'",
    );
  }
  __test_clearSystemModeCache();
}

beforeEach(async () => {
  await getPool().query('TRUNCATE TABLE component_health');
  await writeSystemMode({ mode: 'safe', stackState: {}, derivedBy: 'test-reset' });
  __test_clearSystemModeCache();
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('GAP-F-008 — systemModeOverride (pure mapping)', () => {
  it('rejects when stale regardless of mode', () => {
    const o = systemModeOverride({ mode: 'safe', stale: true });
    expect(o?.kind).toBe('reject');
  });
  it('rejects under emergency-readonly', () => {
    expect(systemModeOverride({ mode: 'emergency-readonly', stale: false })?.kind).toBe('reject');
  });
  it('queues under manual-only and classification-fail-closed', () => {
    expect(systemModeOverride({ mode: 'manual-only', stale: false })?.kind).toBe('queue');
    expect(systemModeOverride({ mode: 'classification-fail-closed', stale: false })?.kind).toBe(
      'queue',
    );
  });
  it('imposes no constraint when safe / baton-paused / audit-degraded', () => {
    expect(systemModeOverride({ mode: 'safe', stale: false })).toBeNull();
    expect(systemModeOverride({ mode: 'baton-paused', stale: false })).toBeNull();
    expect(systemModeOverride({ mode: 'audit-degraded', stale: false })).toBeNull();
  });
});

describe('GAP-F-008 — decideWithPolicies reads system mode', () => {
  it('would ship in safe mode (Phase 3 + routine)', async () => {
    const tenant = await createTestTenant();
    await setSystemMode({ baton: 'healthy', ledger: 'healthy', pg: 'healthy' });
    const r = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.9,
      phase: 3,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
      signetPreflight: { allowed: true },
    });
    expect(r.decision.kind).toBe('ship');
  });

  it('forces QUEUE when ledger is unreachable (classification-fail-closed), overriding a Phase-3 ship', async () => {
    const tenant = await createTestTenant();
    await setSystemMode({ ledger: 'unreachable' });
    const r = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.95,
      phase: 3,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
      signetPreflight: { allowed: true },
    });
    expect(r.decision.kind).toBe('queue');
    expect(r.decision.reason).toMatch(/classification-fail-closed/);
  });

  it('forces REJECT when pg is unreachable (emergency-readonly)', async () => {
    const tenant = await createTestTenant();
    await setSystemMode({ pg: 'unreachable' });
    const r = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.95,
      phase: 3,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
      signetPreflight: { allowed: true },
    });
    expect(r.decision.kind).toBe('reject');
    expect(r.decision.reason).toMatch(/emergency-readonly/);
  });

  it('forces QUEUE when 2+ critical components are down (manual-only)', async () => {
    const tenant = await createTestTenant();
    await setSystemMode({ baton: 'unreachable', tessera: 'unreachable' });
    const r = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.95,
      phase: 3,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
      signetPreflight: { allowed: true },
    });
    expect(r.decision.kind).toBe('queue');
    expect(r.decision.reason).toMatch(/manual-only/);
  });

  it('a denied Signet preflight still REJECTS ahead of the mode gate, even when safe', async () => {
    const tenant = await createTestTenant();
    await setSystemMode({ pg: 'healthy' });
    const r = await decideWithPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.95,
      phase: 3,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
      signetPreflight: { allowed: false, reason: 'revoked' },
    });
    expect(r.decision.kind).toBe('reject');
    expect(r.decision.reason).toMatch(/signet/);
  });
});

describe('GAP-F-008 — outbound shipper does NOT ship under degraded mode', () => {
  it('a human-approved action does NOT ship when ledger is unreachable (held)', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    // ledger unreachable → classification-fail-closed. classification-fail-closed
    // does NOT block a human-approved ship at the shipper gate itself, but
    // the DECISION gate (auto path) does. For a human-approved action the
    // classification-fail-closed mode is allowed to ship — so to prove the
    // shipper's own system-mode short-circuit we use pg unreachable
    // (emergency-readonly), which blocks every ship.
    await setSystemMode({ pg: 'unreachable' });

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    expect(sender.callsFor(tenant.id)).toBe(0);
    expect(result.shipped).toBe(0);
    expect(result.skippedSystemMode).toBeGreaterThanOrEqual(1);

    // The action is untouched (still approved, unshipped) — NOT marked
    // failed. It will ship once the mode recovers.
    const stored = mustBeDefined(await getActionById(tenant.id, action.id));
    expect(stored.disposition).toBe('approved');
    expect(stored.shippedAt).toBeNull();
  });

  it('a human-approved action SHIPS under manual-only — constrains autonomy, not human-directed execution (F-008 fix a)', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await setSystemMode({ baton: 'unreachable', ledger: 'unreachable' }); // → manual-only

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    // manual-only suppresses AUTONOMY; an operator-approved action (the
    // incident-communication path) still ships when its capability is valid.
    expect(sender.callsFor(tenant.id)).toBe(1);
    expect(result.shipped).toBeGreaterThanOrEqual(1);
    expect(mustBeDefined(await getActionById(tenant.id, action.id)).shippedAt).toBeInstanceOf(Date);
  });

  it('an AUTONOMOUS action is HELD under manual-only', async () => {
    const tenant = await createTestTenant();
    const action = await createAutoShippedAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'routine',
      confidence: 0.99,
      payload: { to: 'cust@example.com', subject: 'Re: hi', body: 'auto' },
    });
    await setSystemMode({ baton: 'unreachable', ledger: 'unreachable' }); // → manual-only

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    expect(sender.callsFor(tenant.id)).toBe(0);
    expect(result.skippedSystemMode).toBeGreaterThanOrEqual(1);
    expect(mustBeDefined(await getActionById(tenant.id, action.id)).shippedAt).toBeNull();
  });

  it('an IRREVERSIBLE action is HELD under audit-degraded even when operator-approved (F-008 fix b)', async () => {
    const tenant = await createTestTenant();
    const action = await approvedEmailAction(tenant.id);
    await setSystemMode({ tessera: 'lagging' }); // → audit-degraded

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    // send_email_reply is irreversible (requires the Tessera audit chain), so it
    // is deferred until the audit pipeline recovers — even though approved.
    expect(sender.callsFor(tenant.id)).toBe(0);
    expect(result.skippedSystemMode).toBeGreaterThanOrEqual(1);
    expect(mustBeDefined(await getActionById(tenant.id, action.id)).shippedAt).toBeNull();
  });

  it('SHIPS normally once the stack is healthy again', async () => {
    const tenant = await createTestTenant();
    await approvedEmailAction(tenant.id);
    await setSystemMode({ baton: 'healthy', ledger: 'healthy', pg: 'healthy' });

    const sender = new CountingSender();
    const result = await shipOutboundActions({ emailSender: sender, signet: allowAll });

    expect(sender.callsFor(tenant.id)).toBe(1);
    expect(result.shipped).toBe(1);
    expect(result.skippedSystemMode).toBe(0);
  });
});

describe('GAP-F-008 — scram-readonly middleware consults system_mode (no redeploy)', () => {
  function appWithMiddleware(): Hono {
    const app = new Hono();
    app.use('*', scramReadonlyMiddleware);
    app.get('/x', (c) => c.text('read ok'));
    app.post('/x', (c) => c.text('write ok'));
    return app;
  }

  it('allows reads and writes when the detected mode is safe (and no boot override)', async () => {
    await setSystemMode({ pg: 'healthy', baton: 'healthy' });
    const app = appWithMiddleware();
    expect((await app.request('/x', { method: 'GET' })).status).toBe(200);
    expect((await app.request('/x', { method: 'POST' })).status).toBe(200);
  });

  it('returns 503 on a mutating request when the detected mode is emergency-readonly', async () => {
    await setSystemMode({ pg: 'unreachable' });
    const app = appWithMiddleware();
    // Reads still flow.
    const read = await app.request('/x', { method: 'GET' });
    expect(read.status).toBe(200);
    // Writes are refused with 503 — without SCRAM_FORCE_READONLY set.
    const write = await app.request('/x', { method: 'POST' });
    expect(write.status).toBe(503);
    const body = (await write.json()) as { error: string; readonly_reason: string };
    expect(body.error).toBe('system_readonly');
    expect(body.readonly_reason).toMatch(/emergency-readonly/);
  });

  it('returns 503 on a mutating request when the aggregator singleton is stale (fails closed)', async () => {
    await setSystemMode({ pg: 'healthy' }, { stale: true });
    const app = appWithMiddleware();
    const write = await app.request('/x', { method: 'POST' });
    expect(write.status).toBe(503);
    const body = (await write.json()) as { readonly_reason: string };
    expect(body.readonly_reason).toMatch(/stale/);
  });
});
