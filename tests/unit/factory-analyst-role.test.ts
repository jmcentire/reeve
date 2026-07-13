// Unit test for the factory-analyst role registration. Confirms the role
// appears in the catalog with the expected shape (privilege class, tools,
// gate-is-the-floor constraint), mirroring business-analyst-role.test.ts.
// Importing the agent module has the side effect of registerRole() at load.

import { describe, expect, it } from 'vitest';
import '../../src/agents/factory-analyst.ts';
import { getRole } from '../../src/domain/role-catalog.ts';

describe('factory-analyst role catalog entry', () => {
  it('registers under id factory-analyst', () => {
    const role = getRole('factory-analyst');
    expect(role).toBeDefined();
    expect(role?.id).toBe('factory-analyst');
    expect(role?.privilegeClass).toBe('coder');
    expect(role?.directability).toBe('principal_only');
    expect(role?.description.length).toBeGreaterThan(20);
    expect(role?.promptPath).toBe('src/agents/prompts/factory-analyst.md');
  });

  it('declares the two PRD tools + the architecture tool, all read-side', () => {
    const role = getRole('factory-analyst');
    const names = role?.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'ask_clarifying_question',
      'declare_prd_well_defined',
      'propose_architecture',
    ]);
    for (const t of role?.tools ?? []) {
      expect(t.kind).toBe('read');
      expect(t.description.length).toBeGreaterThan(0);
    }
  });

  it('declares no hypervisor-gated actions (it only proposes; it ships nothing)', () => {
    const role = getRole('factory-analyst');
    expect(role?.actions).toEqual([]);
  });

  it('states the gate-is-the-sole-authority constraint', () => {
    const role = getRole('factory-analyst');
    const joined = (role?.constraints ?? []).map((c) => c.description).join(' ');
    expect(joined).toMatch(/deterministic comprehensiveness gate|sole authority/i);
  });
});
