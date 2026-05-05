// Unit tests for slug normalization + validation. Pure: no DB.

import { describe, expect, it } from 'vitest';
import {
  RESERVED_SLUGS,
  normalizeSlug,
  suggestSlug,
  validateSlug,
} from '../../src/persistence/tenant-public-profiles.ts';

describe('normalizeSlug', () => {
  it('lowercases and replaces non-slug characters with hyphens', () => {
    expect(normalizeSlug("Bob's Plumbing")).toBe('bob-s-plumbing');
    expect(normalizeSlug('  Spaced Out  ')).toBe('spaced-out');
    expect(normalizeSlug('UPPER')).toBe('upper');
  });

  it('collapses runs of hyphens and trims leading/trailing', () => {
    expect(normalizeSlug('---a----b---')).toBe('a-b');
    expect(normalizeSlug('hello--world')).toBe('hello-world');
  });

  it('returns empty string for fully-non-alphanumeric input', () => {
    expect(normalizeSlug('!!!@@@')).toBe('');
    expect(normalizeSlug('   ')).toBe('');
  });
});

describe('validateSlug', () => {
  it('accepts well-formed kebab-case slugs', () => {
    expect(validateSlug('bobs-plumbing')).toBeNull();
    expect(validateSlug('a1b2-c3d4')).toBeNull();
    expect(validateSlug('abc')).toBeNull();
  });

  it('rejects too-short slugs', () => {
    expect(validateSlug('ab')).toEqual({ kind: 'too_short', min: 3 });
    expect(validateSlug('')).toEqual({ kind: 'too_short', min: 3 });
  });

  it('rejects too-long slugs', () => {
    expect(validateSlug('a'.repeat(51))).toEqual({ kind: 'too_long', max: 50 });
  });

  it('rejects invalid characters', () => {
    expect(validateSlug('Has Caps')).toEqual({ kind: 'invalid_chars' });
    expect(validateSlug('-leading')).toEqual({ kind: 'invalid_chars' });
    expect(validateSlug('trailing-')).toEqual({ kind: 'invalid_chars' });
    expect(validateSlug('under_score')).toEqual({ kind: 'invalid_chars' });
  });

  it('rejects reserved words', () => {
    expect(validateSlug('admin')).toEqual({ kind: 'reserved' });
    expect(validateSlug('api')).toEqual({ kind: 'reserved' });
    expect(validateSlug('operator')).toEqual({ kind: 'reserved' });
    // 'p' is reserved but fails the too_short check first; that's
    // fine — it's still rejected, just for a different reason.
    expect(validateSlug('p')).toEqual({ kind: 'too_short', min: 3 });
  });

  it('reserved set covers every reeve top-level path', () => {
    // Sanity: a few specific routes that would catastrophically
    // collide if a tenant claimed them.
    expect(RESERVED_SLUGS.has('signup')).toBe(true);
    expect(RESERVED_SLUGS.has('login')).toBe(true);
    expect(RESERVED_SLUGS.has('webhooks')).toBe(true);
    expect(RESERVED_SLUGS.has('webhook')).toBe(true);
    expect(RESERVED_SLUGS.has('health')).toBe(true);
  });
});

describe('suggestSlug', () => {
  it('seeds a slug from a tenant display name', () => {
    expect(suggestSlug("Bob's Plumbing")).toBe('bob-s-plumbing');
    expect(suggestSlug('Acme Co')).toBe('acme-co');
  });

  it('caps the suggestion at the max length', () => {
    const long = 'X'.repeat(200);
    expect(suggestSlug(long).length).toBeLessThanOrEqual(50);
  });
});
