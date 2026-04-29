// PII scrubber. The piece worth pinning down here is correctness:
// every transmitted Sentry event flows through this code, so a bug
// leaks customer data out of the process. Tests cover key matching,
// nested objects, primitives, cycle protection, and case-insensitive
// header keys.

import { describe, expect, it } from 'vitest';
import { redactPiiInString, scrubObject } from '../../src/observability/pii-scrub.js';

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
      message: { fromNumber: '[REDACTED]', body: '[REDACTED]' },
      list: [{ email: '[REDACTED]' }],
    });
  });

  it('redacts message-content fields (the load-bearing privacy case)', () => {
    // body, bodyText, text, subject, displayName, notes, address, to:
    // these are the field names that hold customer-authored content
    // across telephony, email, and operator-chat surfaces.
    const out = scrubObject({
      body: 'Hi, my account number is 1234',
      bodyText: 'same as above for email',
      text: 'Telnyx-style SMS payload',
      subject: 'Re: please refund',
      displayName: 'Jane Doe',
      notes: 'Customer called 3x; verbal complaint about pricing',
      address: '123 Main St, Anytown, OR 97201',
      to: 'jane@example.org',
    }) as Record<string, string>;
    for (const k of Object.keys(out)) {
      expect(out[k]).toBe('[REDACTED]');
    }
  });

  it('handles primitives and nulls without modification', () => {
    expect(scrubObject(42)).toBe(42);
    expect(scrubObject('plain')).toBe('plain');
    expect(scrubObject(null)).toBe(null);
    expect(scrubObject(undefined)).toBe(undefined);
  });

  it('redacts every variant we use across the codebase', () => {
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

  it('case-insensitively matches header-style keys', () => {
    // Hono lowercases inbound headers, but Node ServerResponse and
    // some Sentry integrations preserve source casing. The scrubber
    // must catch both.
    const out = scrubObject({
      Authorization: 'Bearer xyz',
      Cookie: 'session=abc',
      AUTHORIZATION: 'Bearer xyz',
      authorization: 'Bearer xyz',
    }) as Record<string, string>;
    for (const k of Object.keys(out)) {
      expect(out[k]).toBe('[REDACTED]');
    }
  });

  it('breaks cycles instead of stack-overflowing', () => {
    const a: Record<string, unknown> = { tenantId: 't-1' };
    const b: Record<string, unknown> = { other: a };
    a.back = b;
    // Without cycle protection this would recurse forever.
    const out = scrubObject(a) as Record<string, unknown>;
    expect(out.tenantId).toBe('t-1');
    // The cycle is replaced with a sentinel; we don't care about the
    // exact shape, only that recursion terminated.
    expect(JSON.stringify(out)).toContain('[CYCLE]');
  });

  it('handles self-referential errors (Error.cause = self)', () => {
    const err: { name: string; message: string; cause?: unknown } = {
      name: 'Error',
      message: 'boom',
    };
    err.cause = err;
    expect(() => scrubObject(err)).not.toThrow();
  });
});

describe('redactPiiInString', () => {
  it('redacts email addresses embedded in free text', () => {
    // The Postgres unique-constraint message that motivated the
    // string-level redactor.
    const msg =
      'duplicate key value violates unique constraint "operators_email_key" DETAIL: Key (email)=(jane@example.org) already exists.';
    const out = redactPiiInString(msg);
    expect(out).not.toContain('jane@example.org');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts E.164 phone numbers embedded in free text', () => {
    const msg = 'failed to deliver SMS to +15555550100 — vendor returned 500';
    const out = redactPiiInString(msg);
    expect(out).not.toContain('+15555550100');
    expect(out).toContain('[REDACTED]');
  });

  it('preserves messages that contain no PII patterns', () => {
    const msg = 'policy denied at ship time — refund_max_amount';
    expect(redactPiiInString(msg)).toBe(msg);
  });

  it('redacts multiple occurrences', () => {
    const msg = 'merge conflict between alice@example.com and bob@example.com';
    const out = redactPiiInString(msg);
    expect(out).not.toContain('alice@example.com');
    expect(out).not.toContain('bob@example.com');
    // Two REDACTED tokens.
    expect(out.match(/\[REDACTED\]/g)).toHaveLength(2);
  });
});
