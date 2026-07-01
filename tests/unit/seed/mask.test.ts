// Deterministic, format-preserving masker. The load-bearing property is that
// masking a contact reproduces the SAME valid value on every re-seed, so the
// persona threads findOrCreateCustomerBy* to the SAME customer row. These
// tests pin: coverage of every PII field name, determinism, format validity,
// no-leak, and non-PII pass-through.

import { describe, expect, it } from 'vitest';
import { PII_FIELD_NAMES } from '../../../src/observability/pii-fields.js';
import { makeMasker, maskObject, maskValue } from '../../../src/seed/mask.js';
import { makeRng } from '../../../src/seed/prng.js';

const EMAIL_RE = /^[a-z0-9.]+@example\.[a-z]+$/;
const E164_RE = /^\+1\d{10}$/;

function everyPiiField(): Record<string, string> {
  const obj: Record<string, string> = {};
  for (const name of PII_FIELD_NAMES) {
    obj[name] = `real-${name}-secret-value`;
  }
  return obj;
}

describe('maskObject', () => {
  it('masks every field name in PII_FIELD_NAMES (no un-masked PII key survives)', () => {
    const original = everyPiiField();
    const masked = maskObject(original, makeRng('cover'));
    for (const name of PII_FIELD_NAMES) {
      expect(masked[name], `field ${name} should be masked`).not.toBe(original[name]);
      expect(typeof masked[name]).toBe('string');
    }
  });

  it('is deterministic — same input + same seed → identical output', () => {
    const original = everyPiiField();
    expect(maskObject(original, makeRng('s'))).toEqual(maskObject(original, makeRng('s')));
  });

  it('different seed → different masked identity', () => {
    const persona = { email: 'alice@realco.com', phoneE164: '+15551234567' };
    const a = maskObject(persona, makeRng('seed-A'));
    const b = maskObject(persona, makeRng('seed-B'));
    expect(a).not.toEqual(b);
  });

  it('leaves non-PII fields untouched', () => {
    const row = { email: 'x@realco.com', status: 'active', amountCents: 4200, id: 'cust_1' };
    const masked = maskObject(row, makeRng('s'));
    expect(masked.status).toBe('active');
    expect(masked.amountCents).toBe(4200);
    expect(masked.id).toBe('cust_1');
    expect(masked.email).not.toBe('x@realco.com');
  });

  it('recurses into nested objects and arrays (key-name based, any depth)', () => {
    const row = {
      customer: { displayName: 'Real Person', notes: 'sensitive note' },
      recipients: [{ email: 'a@realco.com' }, { email: 'b@realco.com' }],
    };
    const masked = maskObject(row, makeRng('s'));
    expect(masked.customer.displayName).not.toBe('Real Person');
    expect(masked.customer.notes).not.toBe('sensitive note');
    expect(masked.recipients[0]?.email).toMatch(EMAIL_RE);
    expect(masked.recipients[1]?.email).toMatch(EMAIL_RE);
  });

  it('preserves Date values (timestamps are not PII)', () => {
    const now = new Date(1_700_000_000_000);
    const masked = maskObject({ createdAt: now, email: 'x@realco.com' }, makeRng('s'));
    expect(masked.createdAt).toBe(now);
  });
});

describe('maskValue — format preservation', () => {
  it('email → valid, lowercased, on the reserved example.* domain', () => {
    const out = maskValue('email', 'Alice.Smith@RealCo.IO', makeRng('s'));
    expect(typeof out).toBe('string');
    expect(out as string).toMatch(EMAIL_RE);
    expect(out as string).toBe((out as string).toLowerCase());
    // TLD preserved from the source domain.
    expect(out as string).toMatch(/@example\.io$/);
  });

  it('the `to` recipient field is masked as an email', () => {
    expect(maskValue('to', 'someone@realco.com', makeRng('s')) as string).toMatch(EMAIL_RE);
  });

  it('phone / phoneE164 / fromNumber / toNumber → valid +1 E164', () => {
    for (const field of ['phone', 'phoneE164', 'fromNumber', 'toNumber']) {
      const out = maskValue(field, '+15551234567', makeRng('s'));
      expect(out as string, field).toMatch(E164_RE);
    }
  });

  it('displayName → "First Last"', () => {
    expect(maskValue('displayName', 'Jane Doe', makeRng('s')) as string).toMatch(
      /^[A-Z][a-z]+ [A-Z][a-z]+$/,
    );
  });

  it('body → length-similar text, not the original', () => {
    const original = 'Hi, can you come fix my sink tomorrow morning please?';
    const out = maskValue('body', original, makeRng('s')) as string;
    expect(out).not.toBe(original);
    expect(out.length).toBeLessThanOrEqual(original.length + 12);
  });

  it('is a stable function of (field, value) — same input → same output', () => {
    expect(maskValue('email', 'alice@realco.com', makeRng('s'))).toBe(
      maskValue('email', 'alice@realco.com', makeRng('s')),
    );
    expect(maskValue('phone', '+15551234567', makeRng('s'))).toBe(
      maskValue('phone', '+15551234567', makeRng('s')),
    );
  });

  it('email masking is a fixed point (re-masking already-masked email is a no-op)', () => {
    const once = maskValue('email', 'alice@realco.com', makeRng('s')) as string;
    const twice = maskValue('email', once, makeRng('s')) as string;
    expect(twice).toBe(once);
  });

  it('leaves null / undefined alone (no PII to leak)', () => {
    expect(maskValue('email', null, makeRng('s'))).toBeNull();
    expect(maskValue('phone', undefined, makeRng('s'))).toBeUndefined();
  });
});

describe('makeMasker', () => {
  it('binds maskObject to a context rng', () => {
    const mask = makeMasker(makeRng('s'));
    const row = { email: 'x@realco.com' };
    expect(mask(row)).toEqual(maskObject(row, makeRng('s')));
  });
});
