// Sentry init flow is environment-driven (DSN-bound) and is exercised
// in production smoke tests, not unit tests. The piece worth pinning
// down here is the PII scrubber: it runs over every event before
// transmission, so a bug here leaks customer data out of the process.

import { describe, expect, it } from 'vitest';
// Re-export the scrub helpers via a test-only path so we don't widen
// sentry.ts's public surface. See note in sentry.ts.
import { __test_scrubObject as scrubObject } from '../../src/observability/sentry.js';

describe('sentry PII scrub', () => {
  it('redacts top-level PII keys', () => {
    const out = scrubObject({
      email: 'x@y.example',
      phone: '+15555550100',
      transcript: 'voicemail body',
      tenantId: 't-1',
    });
    expect(out).toEqual({
      email: '[REDACTED]',
      phone: '[REDACTED]',
      transcript: '[REDACTED]',
      tenantId: 't-1',
    });
  });

  it('redacts nested PII keys', () => {
    const out = scrubObject({
      tenantId: 't-1',
      message: { fromNumber: '+15555550100', body: 'hi' },
      list: [{ email: 'a@b.example' }],
    });
    expect(out).toEqual({
      tenantId: 't-1',
      message: { fromNumber: '[REDACTED]', body: 'hi' },
      list: [{ email: '[REDACTED]' }],
    });
  });

  it('handles primitives and nulls without modification', () => {
    expect(scrubObject(42)).toBe(42);
    expect(scrubObject('plain')).toBe('plain');
    expect(scrubObject(null)).toBe(null);
    expect(scrubObject(undefined)).toBe(undefined);
  });

  it('redacts every variant we use across the codebase', () => {
    // Mirrors the redact list in logger.ts so the two stay in sync.
    const sample = {
      password: 'p',
      token: 't',
      api_key: 'k',
      apiKey: 'k',
      secret: 's',
      authorization: 'a',
      cookie: 'c',
      email: 'e',
      phone: 'p',
      phoneE164: 'p',
      fromNumber: 'p',
      toNumber: 'p',
      phoneNumber: 'p',
      recordingUrl: 'r',
      transcript: 't',
    };
    const out = scrubObject(sample) as Record<string, string>;
    for (const k of Object.keys(sample)) {
      expect(out[k]).toBe('[REDACTED]');
    }
  });

  it('preserves keys not on the redaction list', () => {
    const out = scrubObject({ tenantId: 't-1', actionType: 'send_quote', amountCents: 15000 });
    expect(out).toEqual({ tenantId: 't-1', actionType: 'send_quote', amountCents: 15000 });
  });
});
