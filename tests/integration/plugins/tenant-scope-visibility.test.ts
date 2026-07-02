// Integration tests for per-tenant contribution SCOPING at the wired authz
// surfaces (factory plan Phase 5 / gap 7) against a real Postgres.
//
// Proves, end to end:
//   (1) BEHAVIOR PRESERVATION — with no enablement rows and only first-party
//       contributions (today's fleet state), the review-queue visibility list
//       and the dispatch gate return EXACTLY what they do on main.
//   (2) CROSS-TENANT PROPERTY — a plugin-origin action type enabled for tenant
//       A only is VISIBLE + dispatchable for A and INVISIBLE + fail-closed for
//       tenant B, consistently across the wired surfaces (review-queue list +
//       handler dispatch).
//
// A plugin action type is simulated by recording its origin
// (recordContributionOrigin) — the exact effect the plugin loader has when it
// registers a plugin's contribution — so the test needs no on-disk plugin. The
// origin surface is cleared after each test (unrecorded ⇒ first-party default,
// so first-party behavior is untouched).

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { TenantEmailSender } from '../../../src/adapters/email/tenant-sender-interface.js';
import {
  __test_clearContributionOrigins,
  actionTypeOrigin,
  recordContributionOrigin,
} from '../../../src/domain/contribution-origin.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import {
  createAction,
  getActionById,
  listPendingActionsForRole,
} from '../../../src/persistence/actions.js';
import { listEvents } from '../../../src/persistence/events.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { enableModule } from '../../../src/persistence/tenant-module-enablement.js';
import { actionTypeAppliesForTenant } from '../../../src/plugins/tenant-scope.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterEach(() => {
  // Drop the simulated plugin action-type origin; first-party types default to
  // first-party (unrecorded), so this never touches first-party behavior.
  __test_clearContributionOrigins('action-handler');
  __test_clearContributionOrigins('review-class');
});

afterAll(async () => {
  await closeAllPools();
});

const PLUGIN = 'acme.scope';
const PLUGIN_TYPE = 'acme.scope/emit_widget';

async function ownerOf(tenantId: Parameters<typeof createOperator>[0]) {
  return createOperator(tenantId, {
    email: `owner-${Math.random().toString(36).slice(2, 8)}@example.com`,
    displayName: 'Owner',
    role: 'owner',
    status: 'active',
  });
}

describe('tenant-scope: behavior preservation (first-party unchanged)', () => {
  it('a first-party action is visible to the owner with NO enablement rows', async () => {
    const tenant = await createTestTenant('bp');
    const owner = await ownerOf(tenant.id);
    const action = await createAction(tenant.id, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.9,
      payload: { to: 'c@example.com', subject: 'hi', body: 'hello' },
    });

    const visible = await listPendingActionsForRole(tenant.id, owner.role, owner.id);
    expect(visible.map((a) => a.id)).toContain(action.id);
    // The dispatch gate's decision function: first-party ⇒ applies for every
    // tenant, no enablement needed (short-circuit, unchanged behavior).
    expect(await actionTypeAppliesForTenant(tenant.id, 'send_email_reply')).toBe(true);
  });
});

describe('tenant-scope: cross-tenant plugin scoping (property)', () => {
  it('a plugin action enabled for A only is visible for A, invisible for B', async () => {
    // Simulate the plugin loader tagging this action type with its plugin id.
    recordContributionOrigin('action-handler', PLUGIN_TYPE, PLUGIN);
    expect(actionTypeOrigin(PLUGIN_TYPE)).toBe(PLUGIN);

    const tenantA = await createTestTenant('scope-a');
    const tenantB = await createTestTenant('scope-b');
    const ownerA = await ownerOf(tenantA.id);
    const ownerB = await ownerOf(tenantB.id);

    const actionA = await createAction(tenantA.id, {
      proposedBy: 'operator-facing',
      actionType: PLUGIN_TYPE,
      reviewClass: 'sensitive',
      confidence: 1,
      payload: {},
    });
    const actionB = await createAction(tenantB.id, {
      proposedBy: 'operator-facing',
      actionType: PLUGIN_TYPE,
      reviewClass: 'sensitive',
      confidence: 1,
      payload: {},
    });

    // BEFORE enabling anyone: fail-closed for BOTH tenants (no enablement row).
    expect(await actionTypeAppliesForTenant(tenantA.id, PLUGIN_TYPE)).toBe(false);
    expect(await actionTypeAppliesForTenant(tenantB.id, PLUGIN_TYPE)).toBe(false);
    expect(
      (await listPendingActionsForRole(tenantA.id, ownerA.role, ownerA.id)).map((a) => a.id),
    ).not.toContain(actionA.id);
    expect(
      (await listPendingActionsForRole(tenantB.id, ownerB.role, ownerB.id)).map((a) => a.id),
    ).not.toContain(actionB.id);

    // Enable the module for A ONLY.
    await enableModule(tenantA.id, { pluginId: PLUGIN, actor: 'operator:ownerA' });

    // A now sees + resolves the plugin action; B still does not (RLS + scoping).
    expect(await actionTypeAppliesForTenant(tenantA.id, PLUGIN_TYPE)).toBe(true);
    expect(await actionTypeAppliesForTenant(tenantB.id, PLUGIN_TYPE)).toBe(false);
    const visibleA = await listPendingActionsForRole(tenantA.id, ownerA.role, ownerA.id);
    const visibleB = await listPendingActionsForRole(tenantB.id, ownerB.role, ownerB.id);
    expect(visibleA.map((a) => a.id)).toContain(actionA.id);
    expect(visibleB.map((a) => a.id)).not.toContain(actionB.id);
  });
});

describe('tenant-scope: dispatch gate fails closed', () => {
  it('a plugin action for a tenant that did NOT enable the module is blocked at ship time', async () => {
    recordContributionOrigin('action-handler', PLUGIN_TYPE, PLUGIN);
    const tenant = await createTestTenant('dispatch'); // module NOT enabled
    const action = await createAction(tenant.id, {
      proposedBy: 'operator-facing',
      actionType: PLUGIN_TYPE,
      reviewClass: 'sensitive',
      confidence: 1,
      payload: {},
      disposition: 'approved', // shippable
    });

    let emailSends = 0;
    const stubEmailSender: TenantEmailSender = {
      vendor: 'stub',
      send: async () => {
        emailSends += 1;
        return { externalId: 'x', externalThreadId: 't' };
      },
    };

    await shipOutboundActions({ emailSender: stubEmailSender });

    // The action is terminalized fail-closed — the plugin capability never ran.
    const reloaded = mustBeDefined(await getActionById(tenant.id, action.id), 'action');
    expect(reloaded.disposition).toBe('failed');
    expect(reloaded.shippedAt).toBeNull();
    expect(emailSends).toBe(0);

    // A distinct, auditable security receipt was appended for the tenant.
    const receipts = await listEvents(tenant.id, { eventType: 'security.module_not_enabled' });
    expect(receipts).toHaveLength(1);
    expect(mustBeDefined(receipts[0], 'receipt').payload.action_type).toBe(PLUGIN_TYPE);
    expect(mustBeDefined(receipts[0], 'receipt').payload.reason_code).toBe(
      'module_not_enabled_for_tenant',
    );
  });
});
