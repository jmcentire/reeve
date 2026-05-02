// Pure logic for the TCPA component: opt-out keyword detection.
// Conservative matching — exact single-word match, case- and
// whitespace-insensitive — so a longer message containing "stop" but
// meaning something else doesn't trigger revocation.

import { describe, expect, it } from 'vitest';
import { isStartKeyword, isStopKeyword } from '../../src/compliance/tcpa.js';

describe('isStopKeyword', () => {
  it('matches the canonical CTIA opt-out keywords case-insensitively', () => {
    for (const k of ['STOP', 'stop', 'Stop', 'StoP']) {
      expect(isStopKeyword(k), k).toBe(true);
    }
    for (const k of ['END', 'CANCEL', 'UNSUBSCRIBE', 'QUIT', 'STOPALL']) {
      expect(isStopKeyword(k), k).toBe(true);
    }
  });

  it('trims surrounding whitespace before matching', () => {
    expect(isStopKeyword('  STOP  ')).toBe(true);
    expect(isStopKeyword('\nstop\n')).toBe(true);
  });

  it('does not match longer messages that contain the keyword', () => {
    // A customer messaging "don't stop, please call" did not opt out.
    expect(isStopKeyword("don't stop")).toBe(false);
    expect(isStopKeyword('please stop calling me')).toBe(false);
    expect(isStopKeyword('STOP by tomorrow at 3pm')).toBe(false);
  });

  it('does not match unrelated short messages', () => {
    expect(isStopKeyword('hi')).toBe(false);
    expect(isStopKeyword('thanks')).toBe(false);
    expect(isStopKeyword('')).toBe(false);
  });
});

describe('isStartKeyword', () => {
  it('matches canonical opt-in keywords', () => {
    for (const k of ['START', 'start', 'YES', 'unstop']) {
      expect(isStartKeyword(k), k).toBe(true);
    }
  });

  it('does not match longer messages', () => {
    expect(isStartKeyword('yes please call')).toBe(false);
    expect(isStartKeyword('start tomorrow at 10am')).toBe(false);
  });
});
