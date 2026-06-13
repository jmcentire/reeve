// Unit tests for the per-role operator-tool filter (B2B essentials #1).
// Exhaustive: every (role, tool) pairing has an explicit expectation.
//
// What this guards: the gate map in src/agents/operator.ts and the
// predicates in src/domain/operator-authority.ts. If a contributor adds
// a tool to OPERATOR_TOOLS and forgets to add it to OPERATOR_TOOL_GATES,
// `operatorToolsForRole` falls back to `always_available` for the new
// tool (per the contract in role-gating.ts) — but the role-catalog
// surface and the count assertions below will misbehave, surfacing
// the omission. Same when a role mapping changes.

import { describe, expect, it } from 'vitest';
import { operatorToolsForRole, operatorToolsForRoleAndHat } from '../../src/agents/operator.ts';
import type { OperatorRole } from '../../src/domain/types.ts';

const ALL_TOOL_NAMES = [
  'find_customer_by_query',
  'get_customer_timeline',
  'render_customer_profile',
  'propose_tenant_policy',
  'request_data_access',
  'find_eligible_operators',
  'refresh_pricing_scrape',
] as const;

// Source-of-truth expectations. Mirror the gate map in operator.ts.
// Updating this table is a test you have to update too — that's the
// point: changing role permissions is intentional, not a slip.
const EXPECTED: Readonly<Record<OperatorRole, ReadonlySet<string>>> = {
  owner: new Set([
    'find_customer_by_query',
    'get_customer_timeline',
    'render_customer_profile',
    'propose_tenant_policy',
    'request_data_access',
    'find_eligible_operators',
    'refresh_pricing_scrape',
  ]),
  journeyman: new Set([
    // Customer-data lookups + the team-data ranker; no policy, no financial.
    'find_customer_by_query',
    'get_customer_timeline',
    'render_customer_profile',
    'request_data_access',
    'find_eligible_operators',
  ]),
  apprentice: new Set([
    // Same as journeyman today — apprentices see customer messages
    // (canSeeCustomerMessages is true) and can rank teammates, but
    // can't propose policy or financial actions.
    'find_customer_by_query',
    'get_customer_timeline',
    'render_customer_profile',
    'request_data_access',
    'find_eligible_operators',
  ]),
  bookkeeper: new Set([
    // Bookkeepers don't see customer messages (canSeeCustomerMessages
    // is false). They CAN propose financial work, so refresh_pricing_scrape
    // is in scope. find_eligible_operators is always_available.
    'request_data_access',
    'find_eligible_operators',
    'refresh_pricing_scrape',
  ]),
  read_only: new Set([
    // Read-only operators (compliance reviewers, outside accountants):
    // can't propose anything, can't see customer messages. The team-
    // ranker is the only always_available tool today.
    'find_eligible_operators',
  ]),
};

describe('operatorToolsForRole', () => {
  it('owner sees the full tool list', () => {
    const tools = operatorToolsForRole('owner');
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED.owner].sort());
  });

  it('journeyman gets customer-data + team-data; no policy / no financial', () => {
    const tools = operatorToolsForRole('journeyman');
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED.journeyman].sort());
    expect(tools.find((t) => t.name === 'propose_tenant_policy')).toBeUndefined();
    expect(tools.find((t) => t.name === 'refresh_pricing_scrape')).toBeUndefined();
  });

  it('apprentice gets the same tool set as journeyman in v0.5', () => {
    const tools = operatorToolsForRole('apprentice');
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED.apprentice].sort());
  });

  it('bookkeeper sees financial proposals + team data; no customer messages', () => {
    const tools = operatorToolsForRole('bookkeeper');
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED.bookkeeper].sort());
    expect(tools.find((t) => t.name === 'find_customer_by_query')).toBeUndefined();
    expect(tools.find((t) => t.name === 'get_customer_timeline')).toBeUndefined();
    expect(tools.find((t) => t.name === 'render_customer_profile')).toBeUndefined();
    expect(tools.find((t) => t.name === 'propose_tenant_policy')).toBeUndefined();
    expect(tools.find((t) => t.name === 'request_data_access')).toBeDefined();
  });

  it('read_only sees only the always_available tools', () => {
    const tools = operatorToolsForRole('read_only');
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED.read_only].sort());
  });

  it('every role gets a non-empty tool list (no role is locked out completely)', () => {
    for (const role of Object.keys(EXPECTED) as OperatorRole[]) {
      const tools = operatorToolsForRole(role);
      expect(tools.length).toBeGreaterThan(0);
    }
  });

  it('every name in EXPECTED is a real tool (table is in sync with OPERATOR_TOOLS)', () => {
    const owner = operatorToolsForRole('owner');
    const ownerNames = new Set(owner.map((t) => t.name));
    for (const name of ALL_TOOL_NAMES) {
      expect(ownerNames.has(name)).toBe(true);
    }
  });

  it('active hats narrow role-visible tools without changing the role table', () => {
    expect(
      operatorToolsForRoleAndHat('owner', 'operations')
        .map((t) => t.name)
        .sort(),
    ).toEqual(
      [
        'find_customer_by_query',
        'find_eligible_operators',
        'get_customer_timeline',
        'render_customer_profile',
        'request_data_access',
      ].sort(),
    );
    expect(
      operatorToolsForRoleAndHat('owner', 'admin')
        .map((t) => t.name)
        .sort(),
    ).toEqual(['propose_tenant_policy', 'request_data_access'].sort());
    expect(
      operatorToolsForRoleAndHat('bookkeeper', 'finance')
        .map((t) => t.name)
        .sort(),
    ).toEqual(['refresh_pricing_scrape', 'request_data_access'].sort());
    expect(operatorToolsForRoleAndHat('journeyman', 'finance')).toEqual([]);
  });
});
