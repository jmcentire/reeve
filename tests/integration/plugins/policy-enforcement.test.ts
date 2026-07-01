// GAP-5 / SEQ11 (registry split) — plugin policy enforcement, real Postgres.
//
// The bug this closes: the loader registered a plugin policy RULE but never
// its SCHEMA. At enforcement, isKnownPolicyKey (keyed on the schema registry)
// returned false, so the enabled plugin policy was treated POLICY_UNAVAILABLE
// and the guarded action was held fail-closed FOREVER — the policy silently
// never applied. The mirror bug: a schema WITHOUT a rule is 'known' and
// schema-valid yet no-ops at applyRule (fail-OPEN). This suite proves:
//
//   (1) The loader now registers BOTH the rule and the schema (atomic).
//   (2) An enabled plugin policy ACTUALLY REJECTS a violating action at ship
//       time (policy_denied / failed), NOT held POLICY_UNAVAILABLE.
//   (3) A schema-only key (no rule) is treated as NOT enforceable — verdict
//       `unavailable` with the DISTINCT reason `policy_rule_unavailable`.

import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { checkPolicies, hasPolicyRule } from '../../../src/hypervisor/policies.js';
import {
  __test_resetPolicySchemas,
  isKnownPolicyKey,
  registerPolicySchema,
} from '../../../src/hypervisor/policy-schema.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  type Action,
  createAction,
  decideAction,
  getActionById,
} from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { applyTenantPolicy } from '../../../src/persistence/tenant-policies.js';
import { getLoadedPlugin, loadPlugin } from '../../../src/plugins/loader.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  linkedConversationFor,
  provisionSendCapabilities,
  registerTestHooks,
  withPrivilegedClient,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

const PLUGIN_ID = 'reeve.testpolicy';
const PLUGIN_KEY = 'reeve.testpolicy/max_widget';
const SCHEMA_ONLY_KEY = 'reeve.testpolicy/schema_only';

function fixtureDir(): string {
  const here = fileURLToPath(import.meta.url);
  return resolvePath(here, '..', 'fixtures', 'policy-plugin');
}

// Records sends; the whole point is that a policy-rejected action NEVER
// reaches it.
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

// An approved send_email_reply carrying a plugin-specific field the plugin
// policy gates on.
async function approvedWidgetEmail(tenantId: never, widgetCount: number): Promise<Action> {
  await provisionSendCapabilities(tenantId);
  const operator = await createOperator(tenantId, {
    email: `op-${Math.random().toString(36).slice(2, 7)}@example.com`,
    displayName: 'Op',
  });
  const conversationId = await linkedConversationFor(tenantId, 'c@example.com');
  const action = await createAction(tenantId, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    conversationId: conversationId as never,
    payload: { to: 'c@example.com', subject: 'Hi', body: 'Hello.', widgetCount },
  });
  await decideAction(tenantId, action.id, { disposition: 'approved', operatorId: operator.id });
  return mustBeDefined(await getActionById(tenantId, action.id));
}

beforeAll(async () => {
  // Load the fixture plugin exactly once for this process (isolate:false).
  if (!getLoadedPlugin(PLUGIN_ID)) {
    await loadPlugin(fixtureDir());
  }
});

afterAll(async () => {
  // Restore the first-party schema seed (drops this suite's plugin +
  // schema-only schemas). Safe: the rule registry is never reset here, and no
  // first-party schema is lost.
  __test_resetPolicySchemas();
  await closeAllPools();
  await closeAuthPool();
});

describe('GAP-5: the loader registers a plugin policy rule AND its schema atomically', () => {
  it('both the rule and the schema are registered for the plugin key', () => {
    // Before the fix, only the rule was registered — isKnownPolicyKey was
    // false and the key was un-enforceable. Both must be present now.
    expect(isKnownPolicyKey(PLUGIN_KEY)).toBe(true);
    expect(hasPolicyRule(PLUGIN_KEY)).toBe(true);
  });
});

describe('GAP-5: an enabled plugin policy REJECTS a violating action at ship time', () => {
  it('a violating send_email_reply fails (policy_denied) — not held POLICY_UNAVAILABLE', async () => {
    const tenant = await createTestTenant();
    // Enable the plugin policy with a cap of 3 widgets.
    await applyTenantPolicy(tenant.id, {
      key: PLUGIN_KEY,
      value: { enabled: true, maxWidgets: 3 },
    });
    // An approved action that violates the cap (10 > 3).
    const action = await approvedWidgetEmail(tenant.id as never, 10);

    const sender = new RecordingSender();
    const result = await shipOutboundActions({ emailSender: sender, limit: 500 });

    // The vendor was never called; the action FAILED on a genuine violation
    // (distinct from the POLICY_UNAVAILABLE hold the old bug produced).
    expect(sender.sends).toHaveLength(0);
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(result.skippedPolicyUnavailable).toBe(0);

    const after = mustBeDefined(await getActionById(tenant.id as never, action.id));
    expect(after.disposition).toBe('failed');
    expect(after.shippedAt).toBeNull();

    const denied = await listEvents(tenant.id, { eventType: 'security.policy_denied' });
    expect(denied.length).toBeGreaterThanOrEqual(1);
    expect(
      denied.some(
        (e) =>
          Array.isArray(e.payload.policy_violations) &&
          JSON.stringify(e.payload.policy_violations).includes(PLUGIN_KEY),
      ),
    ).toBe(true);

    // And crucially NOT held as unavailable.
    const unavailable = await listEvents(tenant.id, {
      eventType: 'security.policy_unavailable',
    });
    expect(unavailable).toHaveLength(0);
  });

  it('a compliant send_email_reply under the cap ships cleanly', async () => {
    const tenant = await createTestTenant();
    await applyTenantPolicy(tenant.id, {
      key: PLUGIN_KEY,
      value: { enabled: true, maxWidgets: 100 },
    });
    await approvedWidgetEmail(tenant.id as never, 2);
    const sender = new RecordingSender();
    const result = await shipOutboundActions({ emailSender: sender, limit: 500 });
    expect(result.shipped).toBeGreaterThanOrEqual(1);
    expect(sender.sends.length).toBeGreaterThanOrEqual(1);
  });
});

describe('SEQ11 split: a schema-only key is NOT enforceable (distinct reason)', () => {
  it('checkPolicies returns unavailable/policy_rule_unavailable for a schema-without-rule key', async () => {
    // Register a SCHEMA with no matching rule — the exact registry-split
    // fail-open. Guard against a duplicate register on a retry.
    if (!isKnownPolicyKey(SCHEMA_ONLY_KEY)) {
      registerPolicySchema(SCHEMA_ONLY_KEY, z.object({ enabled: z.boolean() }).strict());
    }
    expect(isKnownPolicyKey(SCHEMA_ONLY_KEY)).toBe(true);
    expect(hasPolicyRule(SCHEMA_ONLY_KEY)).toBe(false);

    const tenant = await createTestTenant();
    // Persist an enabled policy for the schema-only key (privileged write to
    // model a row a plugin's failed rule-registration would leave behind).
    await withPrivilegedClient(async (client) => {
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await client.query(
        `INSERT INTO tenant_policies (tenant_id, key, value, set_at)
         VALUES ($1, $2, '{"enabled": true}'::jsonb, now())`,
        [tenant.id, SCHEMA_ONLY_KEY],
      );
    });

    const result = await checkPolicies({
      tenantId: tenant.id,
      actionType: 'send_email_reply',
      payload: {},
    });
    expect(result.kind).toBe('unavailable');
    if (result.kind === 'unavailable') {
      expect(result.reasonCode).toBe('policy_rule_unavailable');
    }
  });
});
