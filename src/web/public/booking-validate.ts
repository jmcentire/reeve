// Pure form-validation helpers for the public booking surface.
// No DB, no I/O. Tested in isolation.

const MAX_NAME_LEN = 200;
const MAX_NOTES_LEN = 2000;
const MAX_WINDOW_LEN = 500;
const MAX_PHONE_LEN = 32;
// RFC 5321 caps an address at 320 chars; the beta_interest DB
// constraint uses the same bound. Anything longer is not a real
// address — and an unbounded value would otherwise blow up at the
// citext index (row-size limit) as a 500 rather than a clean 4xx.
const MAX_EMAIL_LEN = 320;
// Service names are short labels chosen from the operator's profile.
// Cap defensively so an oversized free-text value can't reach the
// action payload / message subject and surface as a 500.
const MAX_SERVICE_LEN = 200;

export interface BookingFormInput {
  readonly service: string | null;
  readonly preferredWindow: string;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly notes: string;
  readonly honeypot: string;
}

export type BookingValidationError =
  | { readonly kind: 'honeypot' }
  | { readonly kind: 'missing_name' }
  | { readonly kind: 'missing_contact' }
  | { readonly kind: 'invalid_email' }
  | { readonly kind: 'oversize_field'; readonly field: string };

export interface ValidatedBooking {
  readonly serviceName: string | null;
  readonly preferredWindowText: string;
  readonly contactName: string;
  readonly contactEmail: string | null;
  readonly contactPhoneE164: string | null;
  readonly contactPhoneRaw: string | null;
  readonly notes: string;
}

export type ValidateBookingResult =
  | { readonly ok: true; readonly value: ValidatedBooking }
  | { readonly ok: false; readonly errors: readonly BookingValidationError[] };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateBookingForm(input: BookingFormInput): ValidateBookingResult {
  // Honeypot first — short-circuit silent rejection signal.
  if (input.honeypot.trim().length > 0) {
    return { ok: false, errors: [{ kind: 'honeypot' }] };
  }

  const errors: BookingValidationError[] = [];

  const name = input.name.trim();
  if (name.length === 0) errors.push({ kind: 'missing_name' });
  if (name.length > MAX_NAME_LEN) errors.push({ kind: 'oversize_field', field: 'name' });

  const email = input.email.trim().toLowerCase();
  const phoneRaw = input.phone.trim();

  if (email.length === 0 && phoneRaw.length === 0) {
    errors.push({ kind: 'missing_contact' });
  }
  // Length cap runs before the pattern test: an unbounded but
  // pattern-shaped email must be rejected as a 4xx, never handed to
  // the DB where it would fail as a 500.
  if (email.length > MAX_EMAIL_LEN) {
    errors.push({ kind: 'oversize_field', field: 'email' });
  } else if (email.length > 0 && !EMAIL_PATTERN.test(email)) {
    errors.push({ kind: 'invalid_email' });
  }
  if (phoneRaw.length > MAX_PHONE_LEN) {
    errors.push({ kind: 'oversize_field', field: 'phone' });
  }

  const window = input.preferredWindow.trim().slice(0, MAX_WINDOW_LEN);
  const notes = input.notes.trim().slice(0, MAX_NOTES_LEN);
  const serviceTrimmed = input.service ? input.service.trim() : '';
  if (serviceTrimmed.length > MAX_SERVICE_LEN) {
    errors.push({ kind: 'oversize_field', field: 'service' });
  }
  const serviceName = serviceTrimmed.length > 0 ? serviceTrimmed : null;

  if (input.notes.length > MAX_NOTES_LEN) {
    errors.push({ kind: 'oversize_field', field: 'notes' });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      serviceName,
      preferredWindowText: window,
      contactName: name,
      contactEmail: email.length > 0 ? email : null,
      contactPhoneE164: phoneRaw.length > 0 ? normalizePhone(phoneRaw) : null,
      contactPhoneRaw: phoneRaw.length > 0 ? phoneRaw : null,
      notes,
    },
  };
}

// Best-effort E.164 normalization. Strips everything that isn't a
// digit or leading '+'. If the result is at least 10 digits we
// prefix '+' when it isn't already there. Otherwise we return
// null (the caller treats it as unparseable). v0.5 should plug in
// libphonenumber-js or equivalent for proper region handling; the
// MVP handles US-formatted inputs well enough for design partners.
export function normalizePhone(raw: string): string | null {
  const cleaned = raw.replace(/[^+\d]/g, '');
  if (cleaned.length === 0) return null;
  const digitsOnly = cleaned.replace(/\D/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) return null;
  if (cleaned.startsWith('+')) return `+${digitsOnly}`;
  if (digitsOnly.length === 10) return `+1${digitsOnly}`;
  return `+${digitsOnly}`;
}
