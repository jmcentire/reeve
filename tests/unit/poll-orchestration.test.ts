// Pure tests for shouldPollNow — the backoff predicate that decides whether
// a tenant is eligible for the next polling cycle. No DB, no I/O.

import { describe, expect, it } from 'vitest';
import { tenantId as toTenantId } from '../../src/domain/types.js';
import { shouldPollNow } from '../../src/jobs/poll-gmail.js';
import type { PollingState } from '../../src/persistence/tenant-polling-state.js';

const TID = toTenantId('00000000-0000-0000-0000-000000000001');

function state(overrides: Partial<PollingState>): PollingState {
  return {
    tenantId: TID,
    vendor: 'google',
    channel: 'gmail_inbound',
    cursor: null,
    lastPolledAt: null,
    lastError: null,
    lastErrorAt: null,
    consecutiveErrors: 0,
    ...overrides,
  };
}

describe('shouldPollNow', () => {
  it('polls a tenant with no prior state', () => {
    expect(shouldPollNow(null)).toBe(true);
  });

  it('polls a healthy tenant (consecutiveErrors=0)', () => {
    expect(shouldPollNow(state({ consecutiveErrors: 0 }))).toBe(true);
  });

  it('skips a failing tenant inside the backoff window', () => {
    // 1 consecutive error → 2-minute backoff. 30s after error → still in window.
    const lastErrorAt = new Date('2026-04-27T12:00:00Z');
    const now = new Date('2026-04-27T12:00:30Z');
    expect(shouldPollNow(state({ consecutiveErrors: 1, lastErrorAt }), now)).toBe(false);
  });

  it('polls a failing tenant past the backoff window', () => {
    // 1 error → 2-minute window. 3 minutes after error → eligible.
    const lastErrorAt = new Date('2026-04-27T12:00:00Z');
    const now = new Date('2026-04-27T12:03:00Z');
    expect(shouldPollNow(state({ consecutiveErrors: 1, lastErrorAt }), now)).toBe(true);
  });

  it('caps backoff at 30 minutes regardless of error count', () => {
    // 10 errors → 2^10 = 1024 minutes uncapped. 31 minutes after the last
    // error must be enough to retry; 29 minutes must not.
    const lastErrorAt = new Date('2026-04-27T12:00:00Z');
    const past = new Date('2026-04-27T12:31:00Z');
    const inside = new Date('2026-04-27T12:29:00Z');
    expect(shouldPollNow(state({ consecutiveErrors: 10, lastErrorAt }), past)).toBe(true);
    expect(shouldPollNow(state({ consecutiveErrors: 10, lastErrorAt }), inside)).toBe(false);
  });

  it('polls when errors are recorded but lastErrorAt is missing (defensive)', () => {
    expect(shouldPollNow(state({ consecutiveErrors: 3, lastErrorAt: null }))).toBe(true);
  });
});
