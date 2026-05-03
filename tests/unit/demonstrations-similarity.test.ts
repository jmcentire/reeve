// Unit tests for the v0.5.5 similarity ranker (Jaccard token overlap).
// Integration tests for the DB-backed `getRelevantDemonstrations` are
// covered separately; these tests exercise the pure helpers so the
// ranker behavior is isolated and fast.

import { describe, expect, it } from 'vitest';
import {
  jaccardSimilarity,
  tokenize,
} from '../../src/persistence/demonstrations.ts';

describe('tokenize', () => {
  it('lowercases and splits on word boundaries', () => {
    const tokens = tokenize('Hello! When can you come fix the drain?');
    expect(tokens.has('when')).toBe(false); // stopword
    expect(tokens.has('can')).toBe(true);
    expect(tokens.has('come')).toBe(true);
    expect(tokens.has('fix')).toBe(true);
    expect(tokens.has('drain')).toBe(true);
    // Stopwords dropped:
    expect(tokens.has('the')).toBe(false);
    expect(tokens.has('you')).toBe(false);
    expect(tokens.has('hello')).toBe(false);
  });

  it('drops tokens shorter than 2 characters', () => {
    const tokens = tokenize('I a u 4 ok');
    expect(tokens.has('i')).toBe(false); // too short
    expect(tokens.has('a')).toBe(false); // stopword
    expect(tokens.has('u')).toBe(false); // too short
    expect(tokens.has('4')).toBe(false); // too short
    expect(tokens.has('ok')).toBe(true);
  });

  it('returns empty set for empty/punctuation-only text', () => {
    expect(tokenize('').size).toBe(0);
    expect(tokenize('...').size).toBe(0);
    expect(tokenize('!?').size).toBe(0);
  });

  it('treats numerics as tokens', () => {
    const tokens = tokenize('Confirm appointment at 3pm on 2026-05-09');
    expect(tokens.has('3pm')).toBe(true);
    expect(tokens.has('2026')).toBe(true);
    expect(tokens.has('05')).toBe(true);
    expect(tokens.has('09')).toBe(true);
  });
});

describe('jaccardSimilarity', () => {
  it('returns 1.0 for identical sets', () => {
    const a = new Set(['drain', 'leak', 'kitchen']);
    const b = new Set(['drain', 'leak', 'kitchen']);
    expect(jaccardSimilarity(a, b)).toBe(1);
  });

  it('returns 0 for disjoint sets', () => {
    const a = new Set(['drain', 'leak']);
    const b = new Set(['paint', 'roof']);
    expect(jaccardSimilarity(a, b)).toBe(0);
  });

  it('returns 0 for two empty sets', () => {
    expect(jaccardSimilarity(new Set(), new Set())).toBe(0);
  });

  it('computes intersection over union correctly', () => {
    const a = new Set(['drain', 'leak', 'kitchen']);
    const b = new Set(['drain', 'leak', 'bathroom']);
    // Intersect: drain, leak (2). Union: drain, leak, kitchen, bathroom (4).
    expect(jaccardSimilarity(a, b)).toBeCloseTo(0.5);
  });

  it('handles asymmetric size correctly', () => {
    const small = new Set(['drain']);
    const large = new Set(['drain', 'kitchen', 'leak', 'pipe', 'water']);
    // Intersect: 1. Union: 5. Ratio: 0.2.
    expect(jaccardSimilarity(small, large)).toBeCloseTo(0.2);
    // Symmetric.
    expect(jaccardSimilarity(large, small)).toBeCloseTo(0.2);
  });
});

describe('end-to-end token overlap on realistic inbound shapes', () => {
  it('plumbing drain inquiries score similar to each other', () => {
    const inbound = tokenize('My kitchen sink is clogged and water is backing up');
    const similar = tokenize('Hi, my kitchen drain is clogged again, can you come look?');
    const dissimilar = tokenize('Can you paint my exterior trim next week?');
    expect(jaccardSimilarity(inbound, similar)).toBeGreaterThan(
      jaccardSimilarity(inbound, dissimilar),
    );
  });

  it('appointment confirmations score similarly', () => {
    const inbound = tokenize('Just confirming my appointment for tomorrow at 2pm');
    const similar = tokenize('Wanted to confirm the 2pm appointment');
    const dissimilar = tokenize('I need a quote for replacing my water heater');
    expect(jaccardSimilarity(inbound, similar)).toBeGreaterThan(
      jaccardSimilarity(inbound, dissimilar),
    );
  });

  it('different vertical inquiries score low against each other', () => {
    const plumbing = tokenize('My drain is clogged');
    const hvac = tokenize('My AC is making a strange noise');
    const electrical = tokenize('I need a new outlet installed');
    expect(jaccardSimilarity(plumbing, hvac)).toBeLessThan(0.2);
    expect(jaccardSimilarity(plumbing, electrical)).toBeLessThan(0.2);
    expect(jaccardSimilarity(hvac, electrical)).toBeLessThan(0.2);
  });
});
