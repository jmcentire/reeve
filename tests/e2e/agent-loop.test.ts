// End-to-end Phase 1 agent loop. Proves the components compose:
//
//   inbound email arrives  (ingestEmail with a static fetcher)
//     → message lands in the database
//     → draft cycle runs the receptionist (stub transport returns a draft)
//     → action lands in the review queue
//     → operator approves it via the review-queue HTTP endpoint
//     → outbound shipper picks up the approved action
//     → email is sent via the tenant email sender (stub) with thread reuse
//
// All the moving parts: real Postgres, real Hono router, real auth flow,
// stub LLM transport, stub tenant email sender. No vendor calls.

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  FetchInboundArgs,
  FetchInboundResult,
  InboundEmailFetcher,
  InboundEmailMessage,
} from '../../src/adapters/email/inbound-interface.js';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../src/adapters/email/tenant-sender-interface.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import { draftPendingMessages } from '../../src/jobs/draft-inbound.js';
import { ingestEmail } from '../../src/jobs/email-ingest.js';
import { shipOutboundActions } from '../../src/jobs/outbound-action.js';
import { listPendingActions } from '../../src/persistence/actions.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { findCustomerByEmail } from '../../src/persistence/customer-emails.js';
import { withTenant } from '../../src/persistence/tenant-context.js';
import { getSignet } from '../../src/signet/stub.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

let emailSender: MemoryEmailSender;
let app: ReturnType<typeof buildApp>;

// Seed the global system_mode singleton fresh+safe so scram-readonly
// middleware doesn't 503 the mutating routes (POST /signup, the approve
// endpoint). The stack-health aggregator is OFF under NODE_ENV=test, so
// without this the singleton ages past the staleness threshold and every
// POST is refused. Mirrors the super-admin-console e2e test.
const cleanupConnString =
  process.env.TEST_CLEANUP_DATABASE_URL ??
  'postgres://jmcentire@localhost:5432/reeve_test?sslmode=disable';
let seedPool: pg.Pool | undefined;

async function seedSafeSystemMode(): Promise<void> {
  if (!seedPool) {
    seedPool = new pg.Pool({
      connectionString: cleanupConnString,
      max: 2,
      idleTimeoutMillis: 5_000,
    });
  }
  await seedPool.query(
    `INSERT INTO system_mode (id, mode, stack_state, derived_at, derived_by)
       VALUES ('current', 'safe', '{}'::jsonb, now(), 'agent-loop-e2e')
     ON CONFLICT (id) DO UPDATE
       SET mode = 'safe', stack_state = '{}'::jsonb,
           derived_at = now(), derived_by = 'agent-loop-e2e'`,
  );
}

beforeAll(async () => {
  emailSender = new MemoryEmailSender();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({
    emailSender,
    authFlows: flows,
    baseUrl: BASE,
    secureCookies: false,
  });
  await seedSafeSystemMode();
});

beforeEach(async () => {
  await seedSafeSystemMode();
});

afterAll(async () => {
  if (seedPool) await seedPool.end();
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'agentloop') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

class StaticInboundFetcher implements InboundEmailFetcher {
  readonly vendor = 'google';
  constructor(private readonly batches: readonly InboundEmailMessage[][]) {}
  fetchCalls = 0;
  async fetch(_args: FetchInboundArgs): Promise<FetchInboundResult> {
    const batch = this.batches[Math.min(this.fetchCalls, this.batches.length - 1)] ?? [];
    this.fetchCalls += 1;
    return { messages: batch, nextCursor: String(Date.now()), hasMore: false };
  }
}

const NOOP_DRAFT_RESPONSE: AgentTurnResult = {
  toolUses: [
    {
      toolName: 'flag_for_human_review',
      input: { reason: 'noop response from e2e fixture' },
    },
  ],
  text: null,
  stopReason: 'tool_use',
  usage: { inputTokens: 1, outputTokens: 1 },
};

// Multiplexing transport: returns the canned response once for the call
// matching markerInUserText, and a noop flag for any other call (so
// concurrent tests' messages don't get a misdirected draft).
class MarkerTransport implements AgentTransport {
  calls: AgentTurnArgs[] = [];
  constructor(
    private readonly markerInUserText: string,
    private readonly response: AgentTurnResult,
  ) {}
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.calls.push(args);
    if (args.userText.includes(this.markerInUserText)) return this.response;
    return NOOP_DRAFT_RESPONSE;
  }
}

class StubGmailSender implements TenantEmailSender {
  readonly vendor = 'google';
  sends: { tenantId: string; message: TenantOutboundEmail }[] = [];
  private idCounter = 0;
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push(args);
    this.idCounter += 1;
    return {
      externalId: `gmail-msg-${this.idCounter}`,
      externalThreadId: args.message.externalThreadId ?? `gmail-thr-${this.idCounter}`,
    };
  }
}

async function signUpAndAuthenticate(label: string): Promise<{ cookie: string; tenantId: string }> {
  const email = uniqueEmail(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Plumbing`,
      display_name: `${label} Operator`,
    }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email));
  const tokenMatch = sent.text.match(/token=([A-Za-z0-9_-]+)/);
  const token = mustBeDefined(tokenMatch?.[1]);
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'));
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookieName = mustBeDefined(m?.[1]);
  const cookieValue = mustBeDefined(m?.[2]);
  const cookie = `${cookieName}=${cookieValue}`;
  const tenantId = await tenantIdForCookie(cookieValue);

  // Signup mints a PENDING + unprovisioned tenant (the self_serve authority
  // boundary — see src/web/auth/flows.ts + the saas/self-serve slice). A
  // pending/unprovisioned tenant has NO effective external authority, so the
  // outbound shipper would HOLD every send. Model the production gating that
  // precedes shipping: a platform_admin activates the tenant and provisioning
  // reaches 'ready'. (In production this is the super-admin console + number
  // provisioning; here we drive the same provisioning-service transitions.)
  const { activateTenant, setBillingState, setProvisioningState, setSecurityState } = await import(
    '../../src/jobs/provisioning-service.js'
  );
  const admin = { kind: 'platform_admin' as const, id: 'e2e-founder' };
  const tid = tenantId as never;
  await activateTenant({ actor: admin, tenantId: tid, reason: 'e2e: activate after signup' });
  await setProvisioningState({
    actor: admin,
    tenantId: tid,
    provisioningState: 'provisioning',
    reason: 'e2e',
  });
  await setProvisioningState({
    actor: admin,
    tenantId: tid,
    provisioningState: 'ready',
    reason: 'e2e: provisioned',
  });
  await setBillingState({
    actor: admin,
    tenantId: tid,
    billingState: 'active',
    reason: 'e2e: Stripe subscription active',
  });
  // Honest security_state: model the verified-credentials state so the security
  // gate allows sends (createTenant now defaults fresh tenants to keys_missing).
  await setSecurityState({
    actor: admin,
    tenantId: tid,
    securityState: 'healthy',
    reason: 'e2e: credentials verified',
  });

  return { cookie, tenantId };
}

async function tenantIdForCookie(cookieValue: string): Promise<string> {
  const { getAuthPool } = await import('../../src/persistence/auth-pool.js');
  const { hashToken } = await import('../../src/web/auth/tokens.js');
  const pool = getAuthPool();
  const hash = hashToken(cookieValue);
  const result = await pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM operator_sessions WHERE token_hash = $1 AND revoked_at IS NULL',
    [hash],
  );
  const row = result.rows[0];
  if (!row) throw new Error('no session for cookie');
  return row.tenant_id;
}

describe('Phase 1 agent loop end-to-end', () => {
  it('ingest → draft → approve → ship: inbound email becomes an outbound send via the operator', async () => {
    const op = await signUpAndAuthenticate('loop');

    // The tenant has a connected Gmail account: the Signet capability
    // hard-gate (GAP-F-001) requires the OAuth credential both at
    // propose time (else decide() rejects the draft) and at ship time.
    await getSignet().put({
      tenantId: op.tenantId as never,
      vendor: 'google',
      credentialKey: 'oauth_access_token',
      value: 'ya29.test-token',
    });

    // 1. Inbound email lands.
    const inbound: InboundEmailMessage = {
      externalId: 'bob-loop-1',
      externalThreadId: 'thr-bob-loop',
      from: 'Bob Customer <bob@cust.example>',
      fromAddress: 'bob@cust.example',
      to: ['op@example.com'],
      subject: 'Need a plumber',
      bodyText: 'My kitchen sink is leaking, can you come this week?',
      bodyHtml: null,
      receivedAt: new Date('2026-04-29T10:00:00Z'),
      inReplyToExternalId: null,
      raw: {},
    };
    const inboundFetcher = new StaticInboundFetcher([[inbound]]);
    await ingestEmail({ tenantId: op.tenantId as never, fetcher: inboundFetcher });

    const customer = mustBeDefined(
      await findCustomerByEmail(op.tenantId as never, 'bob@cust.example'),
    );

    // 2. Draft cycle runs the receptionist via stub transport. The
    //    cycle is cross-tenant; we use a marker-keyed transport so any
    //    messages from concurrent tests get a benign flag response,
    //    while our specific message gets the canned proposal we assert on.
    const transport = new MarkerTransport('My kitchen sink is leaking', {
      toolUses: [
        {
          toolName: 'propose_email_reply',
          input: {
            to: 'bob@cust.example',
            subject: 'Re: Need a plumber',
            body: 'Got it, Bob — Tuesday at 2 works. Address?',
            reasoning: 'Customer described a leaking sink; offered Tuesday.',
          },
        },
      ],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 200, outputTokens: 40 },
    });
    await draftPendingMessages({ transport });

    // The receptionist's prompt was personalized with the operator's
    // business name and saw the inbound body — find the call that
    // carried our marker.
    const ourCall = transport.calls.find((c) => c.userText.includes('My kitchen sink is leaking'));
    expect(ourCall).toBeDefined();
    expect(ourCall?.systemPrompt).toContain('loop Plumbing');

    // 3. Pending action exists in the review queue.
    const pending = await listPendingActions(op.tenantId as never, {
      customerId: customer.customerId,
    });
    expect(pending).toHaveLength(1);
    const action = mustBeDefined(pending[0]);
    expect(action.actionType).toBe('send_email_reply');

    // 4. Operator approves via the review-queue HTTP endpoint (htmx path:
    //    HX-Request → resolved-card fragment; the no-JS path 303-redirects).
    const approveRes = await app.request(`/operator/actions/${action.id}/approve`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'HX-Request': 'true' },
    });
    expect(approveRes.status).toBe(200);
    const approveHtml = await approveRes.text();
    expect(approveHtml).toContain('approved');

    // 5. Outbound shipper picks up the approved action.
    const sender = new StubGmailSender();
    await shipOutboundActions({ emailSender: sender });

    // The send went out to the customer with the approved subject + body.
    const sent = mustBeDefined(sender.sends.find((s) => s.tenantId === op.tenantId));
    expect(sent.message).toMatchObject({
      to: 'bob@cust.example',
      subject: 'Re: Need a plumber',
      bodyText: 'Got it, Bob — Tuesday at 2 works. Address?',
    });
    // Thread reuse: the conversation has externalThreadId set from
    // ingestion, so the shipper passes it through.
    expect(sent.message.externalThreadId).toBe('thr-bob-loop');

    // 6. The action row reflects shipped state; disposition stays 'approved'.
    const stored = mustBeDefined(
      await withTenant(op.tenantId as never, async (client) => {
        const r = await client.query<{
          disposition: string;
          shipped_at: Date | null;
          external_send_id: string | null;
        }>('SELECT disposition, shipped_at, external_send_id FROM actions WHERE id = $1', [
          action.id,
        ]);
        return r.rows[0];
      }),
    );
    expect(stored.disposition).toBe('approved');
    expect(stored.shipped_at).toBeInstanceOf(Date);
    expect(stored.external_send_id).toMatch(/^gmail-msg-/);

    // 7. Re-running the draft cycle does not re-draft our message —
    //    action_id is now set, so the cross-tenant cycle no longer
    //    surfaces it. We assert on calls carrying our marker only.
    const callsBeforeReplay = transport.calls.filter((c) =>
      c.userText.includes('My kitchen sink is leaking'),
    ).length;
    await draftPendingMessages({ transport });
    const callsAfterReplay = transport.calls.filter((c) =>
      c.userText.includes('My kitchen sink is leaking'),
    ).length;
    expect(callsAfterReplay).toBe(callsBeforeReplay);

    // 8. Re-running the shipper does not re-ship our action — assert
    //    only on this tenant's sends (other tenants' approvals could
    //    arrive between cycles).
    const ourSendsBefore = sender.sends.filter((s) => s.tenantId === op.tenantId).length;
    await shipOutboundActions({ emailSender: sender });
    const ourSendsAfter = sender.sends.filter((s) => s.tenantId === op.tenantId).length;
    expect(ourSendsAfter).toBe(ourSendsBefore);
  });
});
