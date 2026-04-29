// UUID-shape validator. Used at trust boundaries (URL params, webhook
// path segments) to refuse malformed input before it reaches a
// parameterized SQL query.

import { describe, expect, it } from 'vitest';
import { isUuid } from '../../src/domain/uuid.js';

describe('isUuid', () => {
  it('accepts canonical lowercase v4 UUIDs', () => {
    expect(isUuid('abcdef12-3456-7890-abcd-ef1234567890')).toBe(true);
  });

  it('accepts uppercase UUIDs', () => {
    expect(isUuid('ABCDEF12-3456-7890-ABCD-EF1234567890')).toBe(true);
  });

  it('accepts mixed case', () => {
    expect(isUuid('AbCdEf12-3456-7890-AbCd-Ef1234567890')).toBe(true);
  });

  it('rejects strings with the wrong number of segments', () => {
    expect(isUuid('abcdef12-3456-7890-ef1234567890')).toBe(false);
  });

  it('rejects strings with the wrong segment lengths', () => {
    expect(isUuid('abcdef-3456-7890-abcd-ef1234567890')).toBe(false);
  });

  it('rejects non-hex characters', () => {
    expect(isUuid('zbcdef12-3456-7890-abcd-ef1234567890')).toBe(false);
  });

  it('rejects empty / whitespace / null / undefined', () => {
    expect(isUuid('')).toBe(false);
    expect(isUuid('   ')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid(undefined)).toBe(false);
  });

  it('rejects path-traversal-style payloads', () => {
    expect(isUuid('../../etc/passwd')).toBe(false);
    expect(isUuid('abcdef12-3456-7890-abcd-ef12345678/x')).toBe(false);
  });
});
