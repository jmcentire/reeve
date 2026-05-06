// Unit tests for the in-process register normalizer (#91). Mirrors
// the cases the upstream Transmogrifier library handles, scoped to
// what the operator-chat surface actually sees in practice.

import { describe, expect, it } from 'vitest';
import {
  detectRegister,
  normalizeForLlm,
  rewriteToDirect,
} from '../../src/transmogrifier/normalize.ts';

describe('detectRegister', () => {
  it('classifies plain English as direct', () => {
    expect(detectRegister('Check on Bob and tell me what you find.')).toBe('direct');
    expect(detectRegister('Show me the review queue for today.')).toBe('direct');
    expect(detectRegister('')).toBe('direct');
  });

  it('classifies casual openers as casual', () => {
    expect(detectRegister('yo can u check on bob')).toBe('casual');
    expect(detectRegister('Hey, lol just looking at the queue')).toBe('casual');
    expect(detectRegister('sup, did Bob ever pay?')).toBe('casual');
  });

  it('classifies txt-speak as casual', () => {
    expect(detectRegister('did u see ur message')).toBe('casual');
    expect(detectRegister('lemme know if u need anything')).toBe('casual');
    expect(detectRegister('tbh ngl this is fine')).toBe('casual');
  });

  it('classifies API/SDK content as technical when no casual filler', () => {
    expect(detectRegister('Check the JWT validation in the auth middleware.')).toBe('technical');
    expect(detectRegister('I need to look at the migration for tenant_id.')).toBe('technical');
  });

  it('prefers casual over technical when both signals present', () => {
    // Operator typing fast about a technical topic shouldn't lose the
    // register hint that the LLM is most accuracy-sensitive to.
    expect(detectRegister('yo can u check the API logs')).toBe('casual');
  });

  it('classifies academic markers separately', () => {
    expect(detectRegister('Furthermore, the aforementioned reasoning suggests review.')).toBe(
      'academic',
    );
  });

  it('classifies narrative markers separately', () => {
    expect(detectRegister('So there I was, looking at the dashboard...')).toBe('narrative');
  });

  it('classifies emoji-laden messages as casual', () => {
    expect(detectRegister('Just signed off on that 👍')).toBe('casual');
  });
});

describe('rewriteToDirect', () => {
  it('expands casual contractions', () => {
    const r = rewriteToDirect('lemme know if u wanna gonna gotta');
    expect(r.output).toBe('let me know if you want to going to have to');
    expect(r.rewrites).toBeGreaterThan(3);
  });

  it('strips greeting filler', () => {
    const r = rewriteToDirect('yo, can you check Bob?');
    expect(r.output).toBe('can you check Bob?');
    expect(r.rewrites).toBe(1);
  });

  it('substitutes pronoun txt-speak', () => {
    const r = rewriteToDirect('did u send ur reply');
    expect(r.output).toBe('did you send your reply');
  });

  it('expands tbh/ngl/iirc', () => {
    const r = rewriteToDirect('tbh ngl iirc that was last week');
    expect(r.output).toBe('to be honest not going to lie if I recall correctly that was last week');
  });

  it('preserves names that look like txt-speak (case-sensitive boundary)', () => {
    // "U" capitalized should NOT match the lowercase "u" rule.
    const r = rewriteToDirect('Send a note to U Sue.');
    expect(r.output).toBe('Send a note to U Sue.');
    expect(r.rewrites).toBe(0);
  });

  it('returns input unchanged when no rules fire', () => {
    const r = rewriteToDirect('Show me the review queue.');
    expect(r.output).toBe('Show me the review queue.');
    expect(r.rewrites).toBe(0);
  });

  it('collapses double spaces left by deletions', () => {
    const r = rewriteToDirect('yo  bro  what up');
    // 'yo', 'bro' stripped, plus collapsing — exact spacing flexible.
    expect(r.output).not.toMatch(/ {2,}/);
  });
});

describe('normalizeForLlm', () => {
  it('passes direct register through unchanged', () => {
    const r = normalizeForLlm('Check on Bob and report back.');
    expect(r.output).toBe('Check on Bob and report back.');
    expect(r.detected).toBe('direct');
    expect(r.rewrites).toBe(0);
    expect(r.systemPromptAddendum).toBe('');
  });

  it('rewrites casual register and emits a system addendum', () => {
    const r = normalizeForLlm('yo lemme know if u see anything weird tbh');
    expect(r.detected).toBe('casual');
    expect(r.output).not.toBe(r.input);
    expect(r.output).toContain('let me know');
    expect(r.output).toContain('you');
    expect(r.output).toContain('to be honest');
    expect(r.rewrites).toBeGreaterThan(2);
    expect(r.systemPromptAddendum).toMatch(/casual register/);
  });

  it('returns the input verbatim when rewrites would empty the message', () => {
    // A message that is *only* casual filler — ensure we do not
    // collapse it to an empty string before the LLM sees it.
    const r = normalizeForLlm('lol');
    expect(r.detected).toBe('casual');
    // After stripping 'lol' we'd have an empty string; fall back to input.
    expect(r.output).toBe('lol');
  });

  it('does not rewrite technical register even with API tokens', () => {
    const r = normalizeForLlm('Check the JWT validation in the OAuth middleware.');
    expect(r.detected).toBe('technical');
    expect(r.output).toBe('Check the JWT validation in the OAuth middleware.');
    expect(r.systemPromptAddendum).toBe('');
  });
});
