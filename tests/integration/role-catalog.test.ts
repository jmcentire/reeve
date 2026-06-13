// Role catalog parity tests. The catalog is metadata; the actual
// enforcement happens in hypervisor/review-classes.ts, jobs/outbound-
// action.ts, and the policy registry. These tests assert the catalog
// stays in sync with what the system actually wires up.

import { describe, expect, it } from 'vitest';
// Importing each agent module triggers its registerRole() call at
// module load. Importing this batch up-front populates the catalog
// for every assertion below.
import '../../src/agents/logistics.js';
import '../../src/agents/onboarder.js';
import '../../src/agents/operator.js';
import '../../src/agents/pricing-bootstrap.js';
import '../../src/agents/receptionist.js';
import '../../src/agents/scheduler.js';
import '../../src/agents/summarizer.js';

import { actionCategoryFor } from '../../src/domain/operator-authority.js';
import {
  type RoleDefinition,
  findRoleForAction,
  listRoles,
} from '../../src/domain/role-catalog.js';
import { defaultReviewClassFor } from '../../src/hypervisor/review-classes.js';
import { hasActionHandler } from '../../src/jobs/outbound-action.js';

describe('role-catalog inventory', () => {
  it('registers all seven first-party roles', () => {
    const ids = listRoles().map((r) => r.id);
    expect(ids).toEqual([
      'logistics',
      'onboarder',
      'operator-facing',
      'pricing',
      'receptionist',
      'scheduler',
      'summarizer',
    ]);
  });

  it('every role has a non-empty description', () => {
    for (const role of listRoles()) {
      expect(role.description.length).toBeGreaterThan(20);
    }
  });

  it('every role declares privilege class and directability', () => {
    const classes = new Set(['doer', 'pa', 'configurator', 'coder']);
    const directability = new Set(['system', 'subsystem', 'principal_only']);
    for (const role of listRoles()) {
      expect(classes.has(role.privilegeClass), `${role.id} privilegeClass`).toBe(true);
      expect(directability.has(role.directability), `${role.id} directability`).toBe(true);
    }
  });

  it('every role declares at least one tool, action, or constraint', () => {
    // Summarizer has zero tools and zero actions but at least one
    // constraint; the catalog should never have a fully empty role.
    for (const role of listRoles()) {
      const total = role.tools.length + role.actions.length + role.constraints.length;
      expect(total, `role ${role.id} should declare something`).toBeGreaterThan(0);
    }
  });
});

describe('role-catalog ↔ review-classes parity', () => {
  it("every declared action's catalog reviewClass matches the hypervisor's defaultReviewClassFor", () => {
    for (const role of listRoles()) {
      for (const action of role.actions) {
        const baseline = defaultReviewClassFor(action.type);
        expect(
          baseline,
          `${role.id}.${action.type}: catalog says ${action.reviewClass}, hypervisor says ${baseline}`,
        ).toBe(action.reviewClass);
      }
    }
  });

  it("every declared action's catalog category matches the operator-authority category map", () => {
    for (const role of listRoles()) {
      for (const action of role.actions) {
        const expected = actionCategoryFor(action.type);
        expect(
          expected,
          `${role.id}.${action.type}: catalog says ${action.category}, operator-authority says ${expected}`,
        ).toBe(action.category);
      }
    }
  });
});

describe('role-catalog ↔ outbound-handler parity', () => {
  it("every action with dispatch='shipper' has a registered outbound handler", () => {
    let checked = 0;
    for (const role of listRoles()) {
      for (const action of role.actions) {
        if (action.dispatch !== 'shipper') continue;
        checked += 1;
        expect(
          hasActionHandler(action.type),
          `${role.id}.${action.type} declares dispatch='shipper' but no handler registered`,
        ).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("actions with dispatch='on_decide' route through application code at decide-time, not the shipper", () => {
    // The catalog claims propose_pricing_model is on_decide; verify
    // by checking it is NOT in the shipper's handler registry. If
    // some future change registers a shipper handler for it, this
    // test catches the inconsistency so the catalog is updated to
    // match (or the on_decide path is unwired).
    for (const role of listRoles()) {
      for (const action of role.actions) {
        if (action.dispatch !== 'on_decide') continue;
        expect(
          hasActionHandler(action.type),
          `${role.id}.${action.type} declares dispatch='on_decide' but a shipper handler is also registered`,
        ).toBe(false);
      }
    }
  });
});

describe('findRoleForAction', () => {
  it('returns the proposing role for known action types', () => {
    const scheduler = findRoleForAction('book_appointment');
    expect(scheduler?.id).toBe('scheduler');

    const receptionist = findRoleForAction('send_email_reply');
    expect(receptionist?.id).toBe('receptionist');

    const pricing = findRoleForAction('propose_pricing_model');
    expect(pricing?.id).toBe('pricing');

    const operator = findRoleForAction('set_tenant_policy');
    expect(operator?.id).toBe('operator-facing');

    const accessRequest = findRoleForAction('access_request');
    expect(accessRequest?.id).toBe('operator-facing');
  });

  it('returns null for action types no role declares', () => {
    expect(findRoleForAction('something_no_role_proposes')).toBeNull();
  });
});

describe('role-catalog action-type uniqueness', () => {
  it('no action type is declared by more than one role', () => {
    const seen = new Map<string, string>();
    for (const role of listRoles()) {
      for (const action of role.actions) {
        const prior = seen.get(action.type);
        if (prior) {
          throw new Error(`action type ${action.type} declared by both ${prior} and ${role.id}`);
        }
        seen.set(action.type, role.id);
      }
    }
  });
});

describe('role-catalog shape sanity', () => {
  it('action and tool name fields are non-empty strings', () => {
    for (const role of listRoles()) {
      for (const t of role.tools) {
        expect(t.name.length).toBeGreaterThan(0);
        expect(t.description.length).toBeGreaterThan(0);
      }
      for (const a of role.actions) {
        expect(a.name.length).toBeGreaterThan(0);
        expect(a.description.length).toBeGreaterThan(0);
        expect(a.type.length).toBeGreaterThan(0);
      }
    }
  });

  it('constraint enforcement values are from the documented set', () => {
    const allowed = new Set(['db', 'signet', 'tenant_policy', 'role_permission', 'phase']);
    for (const role of listRoles()) {
      for (const c of role.constraints) {
        expect(
          allowed.has(c.enforcement),
          `${role.id} constraint enforcement=${c.enforcement}`,
        ).toBe(true);
      }
    }
  });
});

// Sanity check: the catalog itself is just a TypeScript value; this
// test makes sure listRoles() returns a sorted, stable result so
// downstream UI rendering is deterministic.
describe('listRoles ordering', () => {
  it('returns roles sorted alphabetically by id', () => {
    const ids = listRoles().map((r: RoleDefinition) => r.id);
    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
  });
});
