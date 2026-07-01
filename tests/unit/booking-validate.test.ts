// Unit tests for the booking-form validation + phone normalization.
// Pure: no DB, no I/O.

import { describe, expect, it } from 'vitest';
import { normalizePhone, validateBookingForm } from '../../src/web/public/booking-validate.ts';

const valid = {
  service: 'Drain unclog',
  preferredWindow: 'Tue afternoon',
  name: 'Jane Customer',
  email: 'jane@example.com',
  phone: '',
  notes: 'Slow drain in the kitchen.',
  honeypot: '',
};

describe('validateBookingForm', () => {
  it('accepts a well-formed submission with email only', () => {
    const result = validateBookingForm(valid);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.contactName).toBe('Jane Customer');
      expect(result.value.contactEmail).toBe('jane@example.com');
      expect(result.value.contactPhoneE164).toBeNull();
      expect(result.value.serviceName).toBe('Drain unclog');
    }
  });

  it('accepts phone-only submissions and normalizes US 10-digit input', () => {
    const result = validateBookingForm({ ...valid, email: '', phone: '(503) 555-0199' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.contactPhoneE164).toBe('+15035550199');
      expect(result.value.contactPhoneRaw).toBe('(503) 555-0199');
    }
  });

  it('rejects submissions with neither email nor phone', () => {
    const result = validateBookingForm({ ...valid, email: '', phone: '' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.kind === 'missing_contact')).toBe(true);
    }
  });

  it('rejects submissions with no name', () => {
    const result = validateBookingForm({ ...valid, name: '   ' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.kind === 'missing_name')).toBe(true);
    }
  });

  it('rejects malformed emails', () => {
    const result = validateBookingForm({ ...valid, email: 'not-an-email' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.kind === 'invalid_email')).toBe(true);
    }
  });

  it('returns honeypot error when website field is non-empty', () => {
    const result = validateBookingForm({ ...valid, honeypot: 'http://spam.example' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.kind).toBe('honeypot');
    }
  });

  it('flags oversize notes', () => {
    const result = validateBookingForm({ ...valid, notes: 'x'.repeat(3000) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.kind === 'oversize_field' && e.field === 'notes')).toBe(
        true,
      );
    }
  });

  it('flags an oversize but pattern-shaped email instead of passing it to the DB', () => {
    // Well past the 320-char RFC cap; still matches the email regex,
    // so without an explicit length cap this would slip through to a
    // DB 500. Must be a clean 4xx-mapped validation failure.
    const longEmail = `${'a'.repeat(400)}@example.com`;
    const result = validateBookingForm({ ...valid, email: longEmail });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.kind === 'oversize_field' && e.field === 'email')).toBe(
        true,
      );
      expect(result.errors.some((e) => e.kind === 'invalid_email')).toBe(false);
    }
  });

  it('flags an oversize service name instead of passing it to the DB', () => {
    const result = validateBookingForm({ ...valid, service: 'x'.repeat(300) });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.kind === 'oversize_field' && e.field === 'service')).toBe(
        true,
      );
    }
  });

  it('treats empty service as null (Other / not sure)', () => {
    const result = validateBookingForm({ ...valid, service: null });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.serviceName).toBeNull();
    }
  });
});

describe('normalizePhone', () => {
  it('normalizes a 10-digit US phone with formatting', () => {
    expect(normalizePhone('(503) 555-0199')).toBe('+15035550199');
  });

  it('preserves explicit +country codes', () => {
    expect(normalizePhone('+44 20 1234 5678')).toBe('+442012345678');
  });

  it('returns null for too-short numbers', () => {
    expect(normalizePhone('555')).toBeNull();
  });

  it('returns null for empty string after stripping', () => {
    expect(normalizePhone('---')).toBeNull();
  });
});
