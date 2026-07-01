// Customer phone association. The phone-channel analog of
// customer-emails: when an inbound SMS or call arrives, we dedup on
// the (tenant, phone) pair and either return the existing reeve
// customer or create a new one with the phone attached.
//
// Phones are stored E.164 (`+15551234567`) and the DB enforces the
// shape via a CHECK constraint on `customer_phones.phone_e164`. We
// normalize at the persistence boundary, not in the domain — domain
// types stay shape-agnostic so the same flow can accept a number from
// Telnyx, Twilio (eventually), or a CSV import without each caller
// re-implementing normalization.

import type { Customer, CustomerId, TenantId } from '../domain/types.js';
import { customerId as toCustomerId } from '../domain/types.js';
import { createCustomer } from './customers.js';
import { withTenant } from './tenant-context.js';

export interface CustomerPhone {
  readonly id: string;
  readonly customerId: CustomerId;
  readonly phoneE164: string;
}

interface Row {
  readonly id: string;
  readonly customer_id: string;
  readonly phone_e164: string;
}

// Normalize a phone string into E.164 if possible. Liberal in what we
// accept (operator's CSV may have '(555) 555-0100' or '+1 555-555-0100');
// strict in what we emit (only `+[1-9][0-9]{1,14}`).
//
// Returns null when normalization can't produce a confident E.164 — the
// caller decides whether to store the raw value somewhere or skip the
// row entirely.
export function normalizePhoneE164(input: string, defaultCountry = 'US'): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  // Already in E.164 shape? Accept verbatim.
  const eMatch = trimmed.match(/^\+([1-9][0-9]{1,14})$/);
  if (eMatch) return trimmed;
  // Strip everything that isn't a digit, then bolt on a country code
  // if the operator didn't supply one. v0 only handles US/Canada (NANP)
  // — both share +1 — because that's where every design-partner
  // operator will be. Other locales will need a phone-number library
  // (libphonenumber-js) when we onboard non-US tenants.
  if (defaultCountry !== 'US' && defaultCountry !== 'CA') {
    return null;
  }
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+${digits}`;
  }
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  return null;
}

export async function findCustomerByPhone(
  tenantId: TenantId,
  phoneE164: string,
): Promise<CustomerPhone | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      'SELECT id, customer_id, phone_e164 FROM customer_phones WHERE phone_e164 = $1 LIMIT 1',
      [phoneE164],
    );
    const row = result.rows[0];
    return row
      ? { id: row.id, customerId: toCustomerId(row.customer_id), phoneE164: row.phone_e164 }
      : null;
  });
}

// Attach a phone to a customer. Idempotent on the (tenant, phone) pair —
// if the phone is already attached (to *some* customer; unique key
// prevents two customers sharing one phone), the existing row is
// returned unchanged, never re-pointed at a different customer.
export async function attachPhoneToCustomer(
  tenantId: TenantId,
  customerId: CustomerId,
  phoneE164: string,
): Promise<CustomerPhone> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO customer_phones (tenant_id, customer_id, phone_e164)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, phone_e164)
         DO UPDATE SET customer_id = customer_phones.customer_id
       RETURNING id, customer_id, phone_e164`,
      [tenantId, customerId, phoneE164],
    );
    const row = result.rows[0];
    if (!row) throw new Error('attachPhoneToCustomer returned no row');
    return {
      id: row.id,
      customerId: toCustomerId(row.customer_id),
      phoneE164: row.phone_e164,
    };
  });
}

export interface FindOrCreateByPhoneResult {
  readonly customerId: CustomerId;
  readonly customer: Customer;
  readonly created: boolean;
}

// Find-or-create the canonical reeve customer for a phone number.
// Mirrors findOrCreateCustomerByEmail; phone is the spine of the
// SMS/voice channel the way email is the spine of the email channel.
// `displayNameHint` and `notesHint` are only applied when creating a
// fresh customer — never overwrites operator-curated fields on an
// existing match.
export async function findOrCreateCustomerByPhone(
  tenantId: TenantId,
  phoneE164: string,
  displayNameHint: string | null = null,
  notesHint: string | null = null,
): Promise<FindOrCreateByPhoneResult> {
  // Fast path: the phone is already on file for some customer.
  const existing = await findCustomerByPhone(tenantId, phoneE164);
  if (existing) {
    const customer = await loadCustomer(tenantId, existing.customerId);
    return { customerId: existing.customerId, customer, created: false };
  }
  // Slow path. Two concurrent callers can both miss the fast path for the
  // same phone and both create a customer — the naive version then attaches
  // via the unique (tenant_id, phone_e164) key, so exactly one caller's
  // phone row wins while the loser is left with an orphan customer that
  // owns no phone. Make it atomic by keying off the attach's RETURNING:
  // whichever customer_id the upsert reports back is the real owner. If it
  // is not the customer we just optimistically created, we lost the race —
  // delete our orphan and return the winner instead.
  const candidate = await createCustomer(tenantId, {
    displayName: displayNameHint ?? phoneE164,
    notes: notesHint,
  });
  const attached = await attachPhoneToCustomer(tenantId, candidate.id, phoneE164);
  if (attached.customerId === candidate.id) {
    return { customerId: candidate.id, customer: candidate, created: true };
  }
  // Lost the race: reconcile by removing our now-orphan customer (guarded
  // so we never delete a customer that actually owns a phone) and returning
  // the customer the winning caller attached the phone to.
  await deleteOrphanCustomer(tenantId, candidate.id);
  const winner = await loadCustomer(tenantId, attached.customerId);
  return { customerId: attached.customerId, customer: winner, created: false };
}

// Deletes a just-created customer that lost the find-or-create race. The
// `NOT EXISTS` guard ensures we only ever delete a customer with no phone
// attached, so we can never orphan a phone by racing the delete.
async function deleteOrphanCustomer(tenantId: TenantId, customerId: CustomerId): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query(
      `DELETE FROM customers
        WHERE id = $1
          AND NOT EXISTS (
            SELECT 1 FROM customer_phones WHERE customer_id = $1
          )`,
      [customerId],
    );
  });
}

interface CustomerRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly display_name: string | null;
  readonly notes: string | null;
  readonly status: 'active' | 'archived' | 'merged';
  readonly merged_into_id: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

async function loadCustomer(tenantId: TenantId, id: CustomerId): Promise<Customer> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<CustomerRow>(
      `SELECT id, tenant_id, display_name, notes, status, merged_into_id, created_at, updated_at
         FROM customers WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`customer ${id} not found in tenant ${tenantId}`);
    return {
      id: toCustomerId(row.id),
      tenantId: row.tenant_id as TenantId,
      displayName: row.display_name,
      notes: row.notes,
      status: row.status,
      mergedIntoId: row.merged_into_id ? toCustomerId(row.merged_into_id) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

// SMS consent state per customer phone — TCPA compliance.
// 'unknown' is the default for newly-attached phones (no record); the
// outbound shipper, when TCPA is active, treats unknown as "needs
// explicit grant for marketing class" and "implied consent ok for
// transactional class on a customer-initiated thread."
export type ConsentState = 'granted' | 'revoked' | 'unknown';

export interface PhoneConsent {
  readonly phoneE164: string;
  readonly consentState: ConsentState;
  readonly consentSource: string | null;
  readonly consentRecordedAt: Date | null;
}

interface ConsentRow {
  readonly phone_e164: string;
  readonly consent_state: ConsentState;
  readonly consent_source: string | null;
  readonly consent_recorded_at: Date | null;
}

export async function getPhoneConsent(
  tenantId: TenantId,
  phoneE164: string,
): Promise<PhoneConsent | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<ConsentRow>(
      `SELECT phone_e164, consent_state, consent_source, consent_recorded_at
         FROM customer_phones
        WHERE phone_e164 = $1
        LIMIT 1`,
      [phoneE164],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      phoneE164: row.phone_e164,
      consentState: row.consent_state,
      consentSource: row.consent_source,
      consentRecordedAt: row.consent_recorded_at,
    };
  });
}

export interface RecordConsentArgs {
  readonly phoneE164: string;
  readonly state: ConsentState;
  // Where the state change came from. Free-form so future sources
  // don't require migrations: 'inbound_message', 'explicit_optin',
  // 'stop_keyword', 'operator_recorded'.
  readonly source: string;
}

// Updates consent state for an existing phone. Returns null when the
// phone isn't on file (the caller must attachPhoneToCustomer first).
// Always stamps consent_recorded_at to now() so the audit trail is
// preserved even when the same state is recorded twice in a row.
export async function recordPhoneConsent(
  tenantId: TenantId,
  args: RecordConsentArgs,
): Promise<PhoneConsent | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<ConsentRow>(
      `UPDATE customer_phones
          SET consent_state = $2,
              consent_source = $3,
              consent_recorded_at = now()
        WHERE phone_e164 = $1
        RETURNING phone_e164, consent_state, consent_source, consent_recorded_at`,
      [args.phoneE164, args.state, args.source],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      phoneE164: row.phone_e164,
      consentState: row.consent_state,
      consentSource: row.consent_source,
      consentRecordedAt: row.consent_recorded_at,
    };
  });
}
