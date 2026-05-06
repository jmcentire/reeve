// Slice 7 — taint canary generator unit tests.
//
// Verifies the format matches Baton's CanaryGenerator (8-char hex
// fingerprint, embedded per category in a way the TaintScanner regex
// can detect).

import { describe, expect, it } from 'vitest';
import {
  type CanaryCategory,
  CanaryGenerator,
  containsFingerprint,
} from '../../src/observability/taint/index.js';

const CATEGORIES: CanaryCategory[] = ['email', 'name', 'phone', 'ssn', 'credit_card'];

describe('CanaryGenerator — fingerprint format', () => {
  it('produces 8-char hex fingerprints', () => {
    const gen = new CanaryGenerator();
    for (const c of CATEGORIES) {
      const datum = gen.generate(c);
      expect(datum.fingerprint).toMatch(/^[0-9a-f]{8}$/);
    }
  });

  it('embeds full fingerprint verbatim in email + name', () => {
    const gen = new CanaryGenerator();
    for (const c of ['email', 'name'] as const) {
      const datum = gen.generate(c);
      expect(datum.value).toContain(datum.fingerprint);
    }
  });

  it('splits fingerprint 4+4 across credit_card segments', () => {
    const gen = new CanaryGenerator();
    const datum = gen.generate('credit_card');
    expect(datum.value).toContain(datum.fingerprint.slice(0, 4));
    expect(datum.value).toContain(datum.fingerprint.slice(4, 8));
  });

  it('uses 6-char subset (2+4 split) for ssn + phone — matches Baton format', () => {
    const gen = new CanaryGenerator();
    for (const c of ['ssn', 'phone'] as const) {
      const datum = gen.generate(c);
      expect(datum.value).toContain(datum.fingerprint.slice(0, 2));
      expect(datum.value).toContain(datum.fingerprint.slice(2, 6));
    }
  });
});

describe('CanaryGenerator — seed node attribution', () => {
  it('uses configured seedNode', () => {
    const gen = new CanaryGenerator({ seedNode: 'reeve.test-instance' });
    const datum = gen.generate('email');
    expect(datum.seedNode).toBe('reeve.test-instance');
  });

  it("defaults seedNode to 'reeve.<machine>'", () => {
    const gen = new CanaryGenerator();
    const datum = gen.generate('email');
    expect(datum.seedNode).toMatch(/^reeve\./);
  });
});

describe('containsFingerprint', () => {
  it('finds the verbatim fingerprint in arbitrary text', () => {
    expect(containsFingerprint('user@example.com x abc12345 trailing', 'abc12345')).toBe(true);
  });

  it('finds the split fingerprint (credit-card pattern)', () => {
    expect(containsFingerprint('4242 abcd 0000 1234 (cc with abcd...1234)', 'abcd1234')).toBe(true);
  });

  it('returns false when neither verbatim nor split match', () => {
    expect(containsFingerprint('safe text with no canary', 'deadbeef')).toBe(false);
  });
});

describe('CanaryGenerator — uniqueness', () => {
  it('produces distinct fingerprints across calls', () => {
    const gen = new CanaryGenerator();
    const fps = new Set<string>();
    for (let i = 0; i < 100; i++) {
      fps.add(gen.generate('email').fingerprint);
    }
    expect(fps.size).toBe(100);
  });
});
