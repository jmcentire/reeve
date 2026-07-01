// Unit tests for the human-only allowlist + verified-author binding (plan 06
// Phase 2/4; WSF §3.7). Pure logic, no git/network/DB.
//
// The load-bearing property under test is DENY-WINS: an agent identity can never
// resolve to an enrolled human — even if it is ALSO added to the allowlist —
// because the denylist is checked first and short-circuits. Also covers case /
// whitespace normalization, local-part suffix matching (`*bot` / `*[bot]`), the
// builtin agent denylist, and the segregation triad.

import { describe, expect, it } from 'vitest';
import {
  type HumanRoster,
  buildSegregationPolicy,
  isAgentIdentity,
  loadHumanRoster,
  normalizeEmail,
  resolveEnrolledHuman,
} from '../../../src/factory/identity.js';

const HUMAN_EMAIL = 'jane.dev@example.com';
const HUMAN_ALT_EMAIL = 'jane@personal.example';

// A roster whose allowlist ALSO contains an agent identity — this is the
// adversarial case: the agent is on the positive allowlist, yet DENY-wins must
// still reject it.
function roster(overrides: Partial<HumanRoster> = {}): HumanRoster {
  return {
    humans: [
      { id: 'jane', displayName: 'Jane Dev', emails: [HUMAN_EMAIL, HUMAN_ALT_EMAIL] },
      // Adversarial enrollment: an agent smuggled onto the allowlist.
      { id: 'sneaky-agent', displayName: 'Totally A Human', emails: ['claude-bot@anthropic.com'] },
    ],
    denylist: ['claude*', 'codex*', 'gemini*', '*bot', '*[bot]'],
    builtinAgentDenylist: ['noreply@anthropic.com'],
    ...overrides,
  };
}

describe('normalizeEmail', () => {
  it('lowercases, trims, and strips surrounding angle brackets', () => {
    expect(normalizeEmail('  Jane.Dev@Example.COM ')).toBe('jane.dev@example.com');
    expect(normalizeEmail('<Jane.Dev@Example.com>')).toBe('jane.dev@example.com');
  });
});

describe('isAgentIdentity — denylist patterns', () => {
  const agents = [
    'claude-bot@anthropic.com', // claude* prefix + *bot suffix on local-part
    'codex@openai.com', // codex* prefix
    'gemini-agent@google.com', // gemini* prefix
    'x[bot]@example.com', // *[bot] suffix on local-part
    'ci-runner-bot@example.com', // *bot suffix on local-part
    'noreply@anthropic.com', // builtin exact
  ];
  for (const agent of agents) {
    it(`flags ${agent} as an agent`, () => {
      expect(isAgentIdentity(agent, roster())).toBe(true);
    });
  }

  it('does not flag a real human', () => {
    expect(isAgentIdentity(HUMAN_EMAIL, roster())).toBe(false);
  });

  it('case-folds the agent match (CLAUDE-BOT is still an agent)', () => {
    expect(isAgentIdentity('CLAUDE-BOT@ANTHROPIC.COM', roster())).toBe(true);
  });
});

describe('resolveEnrolledHuman — DENY WINS', () => {
  it('resolves a genuine enrolled human', () => {
    const human = resolveEnrolledHuman(HUMAN_EMAIL, roster());
    expect(human?.id).toBe('jane');
  });

  it('resolves a human via any of their enrolled emails, case-insensitively', () => {
    expect(resolveEnrolledHuman('  JANE@Personal.Example ', roster())?.id).toBe('jane');
  });

  it('rejects an agent identity even though it is ALSO on the allowlist', () => {
    // 'claude-bot@anthropic.com' is enrolled as human 'sneaky-agent' in the
    // roster, yet DENY-wins returns null: an agent can never be a human.
    expect(resolveEnrolledHuman('claude-bot@anthropic.com', roster())).toBeNull();
  });

  it('rejects a builtin agent identity', () => {
    expect(resolveEnrolledHuman('noreply@anthropic.com', roster())).toBeNull();
  });

  it('returns null for an unknown, non-agent identity', () => {
    expect(resolveEnrolledHuman('stranger@example.com', roster())).toBeNull();
  });
});

describe('buildSegregationPolicy', () => {
  const impl = 'claude-bot@anthropic.com'; // an agent MAY implement
  const verifier = 'codex@openai.com'; // an agent / the gates MAY verify

  it('passes when the approver is an enrolled human distinct from impl/verifier', () => {
    const result = buildSegregationPolicy(
      { implementer: impl, verifier, approver: HUMAN_EMAIL },
      roster(),
    );
    expect(result.ok).toBe(true);
    expect(result.violations).toHaveLength(0);
    expect(result.approver?.id).toBe('jane');
  });

  it('fails when implementer == approver (self-approval)', () => {
    const result = buildSegregationPolicy(
      { implementer: HUMAN_EMAIL, verifier, approver: HUMAN_EMAIL },
      roster(),
    );
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain('implementer-equals-approver');
  });

  it('self-approval is caught even across case/whitespace variants of the same email', () => {
    const result = buildSegregationPolicy(
      { implementer: HUMAN_EMAIL, verifier, approver: `  ${HUMAN_EMAIL.toUpperCase()} ` },
      roster(),
    );
    expect(result.violations.map((v) => v.code)).toContain('implementer-equals-approver');
  });

  it('fails when the approver is an agent (approver-is-agent), never enrolled', () => {
    const result = buildSegregationPolicy(
      { implementer: impl, verifier, approver: 'gemini-agent@google.com' },
      roster(),
    );
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain('approver-is-agent');
    expect(result.approver).toBeNull();
  });

  it('fails when the approver is unknown / not enrolled', () => {
    const result = buildSegregationPolicy(
      { implementer: impl, verifier, approver: 'stranger@example.com' },
      roster(),
    );
    expect(result.violations.map((v) => v.code)).toContain('approver-not-enrolled');
  });

  it('fails when verifier == implementer', () => {
    const result = buildSegregationPolicy(
      { implementer: impl, verifier: impl, approver: HUMAN_EMAIL },
      roster(),
    );
    expect(result.violations.map((v) => v.code)).toContain('verifier-equals-implementer');
  });

  it('fails when verifier == approver', () => {
    const result = buildSegregationPolicy(
      { implementer: impl, verifier: HUMAN_EMAIL, approver: HUMAN_EMAIL },
      roster(),
    );
    expect(result.violations.map((v) => v.code)).toContain('verifier-equals-approver');
  });
});

describe('loadHumanRoster — the committed ops/factory/humans.json', () => {
  it('parses and enforces DENY-wins against agent identities', () => {
    const real = loadHumanRoster();
    // Jeremy is the enrolled reference human.
    expect(resolveEnrolledHuman('jandrewmcentire@gmail.com', real)?.id).toBe('jmcentire');
    // The documented agent patterns are denied.
    expect(resolveEnrolledHuman('claude-bot@anthropic.com', real)).toBeNull();
    expect(resolveEnrolledHuman('codex@openai.com', real)).toBeNull();
    expect(resolveEnrolledHuman('x[bot]@example.com', real)).toBeNull();
    expect(isAgentIdentity('noreply@anthropic.com', real)).toBe(true);
  });
});
