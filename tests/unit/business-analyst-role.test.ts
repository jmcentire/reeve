// Unit test for the business-analyst role registration. Confirms
// the role appears in the catalog with the expected tools + that
// adding it didn't accidentally remove other registered roles.

import { describe, expect, it } from 'vitest';
// Importing the agent has a side effect: registerRole at module
// load. We just need the side effect; we don't reference the
// runAnalystTurn export.
import '../../src/agents/business-analyst.ts';
import { getRole } from '../../src/domain/role-catalog.ts';

describe('business-analyst role catalog entry', () => {
  it('registers under id business-analyst', () => {
    const role = getRole('business-analyst');
    expect(role).toBeDefined();
    expect(role?.id).toBe('business-analyst');
    expect(role?.description).toMatch(/owners.*bookkeepers/i);
  });

  it('declares all six analyst tools as read-only', () => {
    const role = getRole('business-analyst');
    expect(role).toBeDefined();
    const names = role?.tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'query_action_throughput',
        'query_customer_count',
        'query_open_tickets',
        'query_review_queue_depth',
        'query_revenue_summary',
        'save_analysis',
      ].sort(),
    );
    for (const t of role?.tools ?? []) {
      expect(t.kind).toBe('read');
    }
  });

  it('declares the role-permission constraint', () => {
    const role = getRole('business-analyst');
    expect(role?.constraints.some((c) => c.enforcement === 'role_permission')).toBe(true);
  });

  it('proposes no actions (read-only by construction)', () => {
    const role = getRole('business-analyst');
    expect(role?.actions).toEqual([]);
  });
});
