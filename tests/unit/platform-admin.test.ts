// Unit tests for the platform-admin allowlist predicate. Pure — passes an
// explicit allowlist so there's no env coupling. Verifies the fail-closed
// default, case-insensitivity, and trimming.

import { describe, expect, it } from 'vitest';
import { isPlatformAdminEmail } from '../../src/web/admin/platform-admin.js';

describe('isPlatformAdminEmail', () => {
  it('fail-closed: an empty allowlist admits nobody', () => {
    const empty = new Set<string>();
    expect(isPlatformAdminEmail('founder@reeve.tools', empty)).toBe(false);
    expect(isPlatformAdminEmail('anyone@example.com', empty)).toBe(false);
  });

  it('admits an exact match', () => {
    const list = new Set(['founder@reeve.tools']);
    expect(isPlatformAdminEmail('founder@reeve.tools', list)).toBe(true);
  });

  it('matches case-insensitively', () => {
    const list = new Set(['founder@reeve.tools']);
    expect(isPlatformAdminEmail('Founder@Reeve.Tools', list)).toBe(true);
    expect(isPlatformAdminEmail('FOUNDER@REEVE.TOOLS', list)).toBe(true);
  });

  it('trims surrounding whitespace on the candidate', () => {
    const list = new Set(['founder@reeve.tools']);
    expect(isPlatformAdminEmail('  founder@reeve.tools  ', list)).toBe(true);
  });

  it('denies an email not on the list', () => {
    const list = new Set(['founder@reeve.tools']);
    expect(isPlatformAdminEmail('intruder@evil.example', list)).toBe(false);
  });

  it('supports multiple admins', () => {
    const list = new Set(['a@reeve.tools', 'b@reeve.tools']);
    expect(isPlatformAdminEmail('a@reeve.tools', list)).toBe(true);
    expect(isPlatformAdminEmail('b@reeve.tools', list)).toBe(true);
    expect(isPlatformAdminEmail('c@reeve.tools', list)).toBe(false);
  });
});
