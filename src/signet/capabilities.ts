// Pure capability map: which credential a given external, irreversible
// action type requires before it may touch a vendor.
//
// This is the policy half of the Signet preflight hard-gate (GAP-F-001).
// `SignetStub.preflight` consults this map, then checks the tenant's
// vault for the named (vendor, credentialKey). Action types absent from
// the map have NO external side effect — internal DB writes such as
// flag_for_human_review, set_tenant_policy, access_request, the booking
// mutations, or proposal records — and so require no capability.
//
// The vendor/credentialKey pairs MUST match how the outbound shipper's
// adapters actually read credentials, or the gate would block (or wave
// through) the wrong thing:
//   - send_email_reply (+ the email aliases) ship via GmailTenantSender,
//     which authenticates with the tenant's Google OAuth access token
//     (vendor 'google', key 'oauth_access_token' — see
//     src/adapters/email/gmail-outbound.ts +
//     src/signet/token-refresh.ts). The refresh path needs the access
//     token credential present; that is the capability we gate on.
//   - send_sms_reply ships via the Telnyx adapter, which reads the
//     tenant's provisioned sender number (vendor 'telnyx', key
//     'sender_number' — see src/adapters/telephony/telnyx.ts +
//     src/jobs/provision-tenant.ts). Without a provisioned number the
//     tenant cannot send SMS, so that credential is the capability.
//
// Pure data + a pure lookup. No I/O, no vendor SDKs. Keeping it pure
// means the hypervisor and the shipper share one source of truth for
// "what does this action need" without either importing the other's
// machinery.

export interface CapabilityRequirement {
  readonly vendor: string;
  readonly credentialKey: string;
  // When true, an expired credential still satisfies the capability
  // because the send path refreshes it on use. OAuth access tokens are
  // refreshed by ensureFreshAccessToken from the stored refresh token
  // (src/signet/token-refresh.ts), so an expired access-token row is a
  // recoverable state, not a missing capability. A *missing* credential
  // still fails the gate regardless of this flag. Defaults to false:
  // for non-refreshable credentials, expiry means the capability is
  // genuinely unusable.
  readonly expiryRecoverable?: boolean;
}

// Email send path: the operator's connected Gmail account. The Gmail
// outbound adapter refreshes from the stored OAuth access token, so an
// expired access-token row is recoverable as long as it is present.
const GOOGLE_OAUTH_ACCESS: CapabilityRequirement = {
  vendor: 'google',
  credentialKey: 'oauth_access_token',
  expiryRecoverable: true,
};

// SMS send path: the tenant's provisioned Telnyx sender number. Never
// carries an expiry today; if one were set it would be a hard denial.
const TELNYX_SENDER_NUMBER: CapabilityRequirement = {
  vendor: 'telnyx',
  credentialKey: 'sender_number',
};

// GAP-F-003: FSM booking-sync path. The Housecall Pro adapter
// authenticates with the tenant's HCP API key (vendor 'housecallpro',
// key 'api_key' — see src/jobs/sync-booking-to-fsm.ts, which reads
// signet.get(tenantId, 'housecallpro', 'api_key'), and
// src/adapters/fsm/housecallpro.ts, which sends it as
// `Authorization: Token <api_key>`). Without that credential the sync
// cannot touch HCP, so it is the capability we gate sync_booking_to_fsm
// on. Not refreshable — a missing key is a hard denial.
const HOUSECALLPRO_API_KEY: CapabilityRequirement = {
  vendor: 'housecallpro',
  credentialKey: 'api_key',
};

// actionType → required credential. Absence means "no external side
// effect → no capability required → allowed". The email aliases share
// the send_email_reply credential because the shipper routes them all
// through GmailTenantSender (see src/jobs/outbound-action.ts).
const CAPABILITY_MAP: Readonly<Record<string, CapabilityRequirement>> = {
  send_email_reply: GOOGLE_OAUTH_ACCESS,
  send_appointment_confirmation: GOOGLE_OAUTH_ACCESS,
  send_faq_reply: GOOGLE_OAUTH_ACCESS,
  send_quote: GOOGLE_OAUTH_ACCESS,
  send_payment_reminder: GOOGLE_OAUTH_ACCESS,
  send_sms_reply: TELNYX_SENDER_NUMBER,
  sync_booking_to_fsm: HOUSECALLPRO_API_KEY,
};

// Returns the credential an action of `actionType` requires before it
// may touch an external system, or null when the action has no external
// side effect (and therefore needs no capability).
export function capabilityForActionType(actionType: string): CapabilityRequirement | null {
  return CAPABILITY_MAP[actionType] ?? null;
}
