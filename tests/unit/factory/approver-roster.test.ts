// Unit tests for the tenant-module approver roster (plan 06 Phase 4).
// Pure logic, no DB / no roster file.
//
// The bridge that lets a tenant's own operator approve a factory module while
// keeping identity.ts's DENY-wins invariant: composeTenantRoster makes operators
// the enrolled humans but carries over the committed agent denylists, so
// resolveEnrolledHuman still rejects an agent identity FIRST.

import { describe, expect, it } from 'vitest';
import { composeTenantRoster } from '../../../src/factory/approver-roster.js';
import { resolveEnrolledHuman } from '../../../src/factory/identity.js';

const AGENT_DENYLISTS = {
  denylist: ['claude*', 'codex*', 'gemini*', '*bot', '*[bot]'],
  builtinAgentDenylist: ['noreply@anthropic.com'],
};

describe('composeTenantRoster + resolveEnrolledHuman', () => {
  it('enrolls a tenant operator so it resolves to an enrolled human', () => {
    const roster = composeTenantRoster(
      [{ id: 'op1', displayName: 'Sam', email: 'sam@example.com' }],
      AGENT_DENYLISTS,
    );
    const human = resolveEnrolledHuman('sam@example.com', roster);
    expect(human).not.toBeNull();
    expect(human?.id).toBe('op1');
  });

  it('rejects an agent identity that is NOT an operator (DENY-wins)', () => {
    const roster = composeTenantRoster(
      [{ id: 'op1', displayName: 'Sam', email: 'sam@example.com' }],
      AGENT_DENYLISTS,
    );
    expect(resolveEnrolledHuman('claude-bot@anthropic.com', roster)).toBeNull();
    expect(resolveEnrolledHuman('noreply@anthropic.com', roster)).toBeNull();
  });

  it('rejects an operator whose email matches an agent pattern (DENY-wins over the allowlist)', () => {
    // Even though this identity is on the per-tenant allowlist (it is an
    // operator), the agent denylist is checked FIRST — it can never approve.
    const roster = composeTenantRoster(
      [{ id: 'op2', displayName: 'Rogue', email: 'evilbot@example.com' }],
      AGENT_DENYLISTS,
    );
    expect(resolveEnrolledHuman('evilbot@example.com', roster)).toBeNull();
  });

  it('rejects an unknown, non-operator human identity (not enrolled)', () => {
    const roster = composeTenantRoster(
      [{ id: 'op1', displayName: 'Sam', email: 'sam@example.com' }],
      AGENT_DENYLISTS,
    );
    expect(resolveEnrolledHuman('stranger@example.com', roster)).toBeNull();
  });
});
