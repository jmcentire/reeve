// SEQ7: buildRfc5322 must reject CRLF-bearing header values (To/Cc/
// In-Reply-To/idempotency key) rather than emit them as extra headers or a
// forged body. Pure logic — no I/O — so this lives in the unit project.

import { describe, expect, it } from 'vitest';
import {
  EmailHeaderInjectionError,
  buildRfc5322,
} from '../../src/adapters/email/gmail-outbound.js';

describe('buildRfc5322 header-injection defense (SEQ7)', () => {
  it('rejects a To value that smuggles a Bcc via CRLF', () => {
    expect(() =>
      buildRfc5322({
        to: 'victim@x.com\r\nBcc: attacker@evil.com',
        subject: 'Hi',
        bodyText: 'body',
      }),
    ).toThrow(EmailHeaderInjectionError);
  });

  it('never emits the injected Bcc header when it throws', () => {
    let raw: string | undefined;
    try {
      raw = buildRfc5322({
        to: 'victim@x.com\r\nBcc: attacker@evil.com',
        subject: 'Hi',
        bodyText: 'body',
      });
    } catch {
      raw = undefined;
    }
    // The build aborted; no message with the injected header was produced.
    expect(raw).toBeUndefined();
  });

  it('rejects a bare-LF injection (no carriage return) in To', () => {
    expect(() =>
      buildRfc5322({
        to: 'victim@x.com\nBcc: attacker@evil.com',
        subject: 'Hi',
        bodyText: 'body',
      }),
    ).toThrow(/CR or LF/);
  });

  it('rejects a CRLF-bearing Cc entry', () => {
    expect(() =>
      buildRfc5322({
        to: 'ok@x.com',
        cc: ['fine@x.com', 'evil@x.com\r\nSubject: spoofed'],
        subject: 'Hi',
        bodyText: 'body',
      }),
    ).toThrow(EmailHeaderInjectionError);
  });

  it('rejects a CRLF-bearing In-Reply-To message id', () => {
    expect(() =>
      buildRfc5322({
        to: 'ok@x.com',
        subject: 'Hi',
        bodyText: 'body',
        inReplyToMessageId: '<a@b>\r\nBcc: attacker@evil.com',
      }),
    ).toThrow(EmailHeaderInjectionError);
  });

  it('rejects a CRLF-bearing idempotency key header value', () => {
    expect(() =>
      buildRfc5322(
        { to: 'ok@x.com', subject: 'Hi', bodyText: 'body' },
        'key\r\nBcc: attacker@evil.com',
      ),
    ).toThrow(EmailHeaderInjectionError);
  });

  it('names the offending header on the thrown error', () => {
    try {
      buildRfc5322({
        to: 'victim@x.com\r\nBcc: attacker@evil.com',
        subject: 'Hi',
        bodyText: 'body',
      });
      throw new Error('expected buildRfc5322 to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EmailHeaderInjectionError);
      expect((err as EmailHeaderInjectionError).headerName).toBe('To');
    }
  });

  it('still builds a clean message when no header contains CRLF', () => {
    const raw = buildRfc5322(
      {
        to: 'bob@customer.example',
        cc: ['team@op.example'],
        subject: 'Hello',
        bodyText: 'How is your sink?',
        inReplyToMessageId: '<orig@gmail.com>',
      },
      'ship:abc-123',
    );
    expect(raw).toContain('To: bob@customer.example');
    expect(raw).toContain('Cc: team@op.example');
    expect(raw).toContain('In-Reply-To: <orig@gmail.com>');
    expect(raw).toContain('X-Reeve-Idempotency-Key: ship:abc-123');
    // No stray CR that isn't part of the RFC 5322 CRLF line terminator: every
    // \r is immediately followed by \n.
    expect(/\r(?!\n)/.test(raw)).toBe(false);
  });
});
