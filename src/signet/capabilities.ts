// Pure capability map: which credential a given external, irreversible
// action type requires before it may touch a vendor.
//
// This is the policy half of the Signet preflight hard-gate (GAP-F-001).
// `SignetStub.preflight` consults this map, then checks the tenant's
// vault for the named (vendor, credentialKey).
//
// DENY-BY-DEFAULT (GAP-F-001 follow-up). The map used to be allow-by-
// absence: an action type with no entry resolved to "no capability →
// allowed". That meant a NEW / plugin / unclassified action type shipped
// ungoverned — fail-OPEN. The classification is now total: every action
// type is EXPLICITLY one of four kinds —
//   - 'required'  → an external side effect gated on a named credential.
//   - 'deferred'  → the immediate mutation is internal, but it creates a
//                   separately governed external-dispatch action.
//   - 'none'      → an internal / no-external-side-effect action (DB
//                   writes, synthetic flags, decide-time activations).
//   - 'unknown'   → not classified by this build. preflight DENIES it.
// An unrecognized action type therefore fails CLOSED until it is
// explicitly classified here — a new role/plugin/action type cannot ship
// an external mutation without a capability decision having been made.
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
//   - sync_booking_to_fsm ships via the Housecall Pro adapter, which
//     authenticates with the tenant's HCP API key (vendor 'housecallpro',
//     key 'api_key' — see src/jobs/sync-booking-to-fsm.ts +
//     src/adapters/fsm/housecallpro.ts).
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
  //
  // GAP-F-001 follow-up #2: "recoverable" is only true if the refresh
  // can actually run, which needs a stored oauth_refresh_token. The
  // preflight therefore verifies that refresh credential is present
  // before honoring this flag for an expired access token. See
  // refreshCredentialKey + SignetStub.preflight.
  readonly expiryRecoverable?: boolean;
  // The credential key the refresh path consumes when expiryRecoverable
  // is true (e.g. 'oauth_refresh_token'). When set, an EXPIRED primary
  // credential is only allowed if THIS credential is also present for
  // the tenant — otherwise the access token cannot be refreshed and
  // allowing it merely defers the failure to the adapter. Required
  // whenever expiryRecoverable is true.
  readonly refreshCredentialKey?: string;
}

// A total classification of an action type. Discriminated on `kind` so
// the caller cannot accidentally treat an unclassified type as allowed.
export type CapabilityClassification =
  // External side effect gated on a named credential.
  | { readonly kind: 'required'; readonly requirement: CapabilityRequirement }
  // Internal source-of-truth mutation whose external projection is a
  // separately governed action. The immediate action does not require the
  // credential, but its receipt must name the deferred capability rather than
  // mislabeling the whole path as internal.
  | {
      readonly kind: 'deferred';
      readonly dispatchActionType: string;
      readonly requirement: CapabilityRequirement;
    }
  // Internal / no-external-side-effect action — no capability required.
  | { readonly kind: 'none' }
  // Not classified by this build — preflight must DENY (fail closed).
  | { readonly kind: 'unknown' };

// Email send path: the operator's connected Gmail account. The Gmail
// outbound adapter refreshes from the stored OAuth access token, so an
// expired access-token row is recoverable — but ONLY when the refresh
// token is also present (the refresh call needs it). refreshCredentialKey
// makes preflight verify that.
const GOOGLE_OAUTH_ACCESS: CapabilityRequirement = {
  vendor: 'google',
  credentialKey: 'oauth_access_token',
  expiryRecoverable: true,
  refreshCredentialKey: 'oauth_refresh_token',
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

// actionType → required credential. Every entry here is an EXTERNAL,
// irreversible vendor mutation. The email aliases share the
// send_email_reply credential because the shipper routes them all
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

// Reeve owns the booking row. book_appointment commits that source-of-truth
// mutation and then proposes sync_booking_to_fsm as a distinct governed HCP
// projection. Calling the booking action simply "none" hid the external reach;
// calling it "required" would incorrectly block Reeve bookings when HCP is
// unavailable. "deferred" records both truths without weakening either gate.
const DEFERRED_CAPABILITY_MAP: Readonly<
  Record<
    string,
    { readonly dispatchActionType: string; readonly requirement: CapabilityRequirement }
  >
> = {
  book_appointment: {
    dispatchActionType: 'sync_booking_to_fsm',
    requirement: HOUSECALLPRO_API_KEY,
  },
};

// Action types with NO external side effect — they require no capability
// and preflight allows them without a vault read. These are explicit (not
// "everything not in CAPABILITY_MAP") so an unclassified action type
// stays 'unknown' and fails closed.
//
// Two groups, both 'none':
//   (a) IMPLEMENTED internal handlers — a DB write, a synthetic flag, or
//       a decide-time activation; no vendor is called.
//   (b) DECLARED-BUT-UNHANDLED action types — known to the hypervisor
//       (DEFAULT_REVIEW_CLASS) but with no registered shipper handler
//       yet. They cannot ship today; the shipper fails them explicitly
//       with a configuration receipt before any side effect. Classifying
//       them 'none' keeps the map total. CRITICAL: when a handler is added for
//       one of these that DOES touch a vendor (issue_refund → Stripe,
//       export_data → an export target), it MUST move into CAPABILITY_MAP
//       with its real credential — leaving it here would ship it
//       ungoverned. The list is the checklist that forces that decision.
const NO_CAPABILITY_ACTION_TYPES: ReadonlySet<string> = new Set<string>([
  // (a) implemented internal handlers / decide-time activations:
  'flag_for_human_review', // synthetic; no handler, no side effect
  'set_tenant_policy', // tenant_policies DB write
  'access_request', // creates an operator context capsule (DB)
  'propose_pricing_model', // activated at decide-time (DB); on_decide dispatch
  'reschedule_appointment', // bookings table write
  'cancel_appointment', // bookings table write
  'propose_supply_pickup_run', // advisory; records the commitment (DB), no vendor
  'request_appointment', // public booking request → DB record, no vendor
  // (b) declared in DEFAULT_REVIEW_CLASS but with no shipper handler yet.
  // No live external side effect today. MOVE TO CAPABILITY_MAP when a
  // vendor-touching handler is added (see the comment above).
  'issue_refund',
  'reply_to_dispute',
  'close_account',
  'export_data',
  'grant_capability',
]);

// Total classification of an action type. Returns:
//   - { kind: 'required', requirement } for external vendor mutations,
//   - { kind: 'deferred' } for an internal mutation whose external projection
//     is separately governed,
//   - { kind: 'none' } for internal / no-side-effect action types,
//   - { kind: 'unknown' } for anything not classified by this build —
//     which preflight DENIES (fail closed).
export function capabilityForActionType(actionType: string): CapabilityClassification {
  const requirement = CAPABILITY_MAP[actionType];
  if (requirement) {
    return { kind: 'required', requirement };
  }
  const deferred = DEFERRED_CAPABILITY_MAP[actionType];
  if (deferred) {
    return { kind: 'deferred', ...deferred };
  }
  if (NO_CAPABILITY_ACTION_TYPES.has(actionType)) {
    return { kind: 'none' };
  }
  return { kind: 'unknown' };
}

export interface ActionAuthorityMetadata {
  readonly capabilityClassification: CapabilityClassification['kind'];
  readonly requiredCapabilities: readonly string[];
  readonly deferredActionType?: string;
  readonly deferredRequiredCapabilities: readonly string[];
}

function capabilityName(requirement: CapabilityRequirement): string {
  return `${requirement.vendor}/${requirement.credentialKey}`;
}

// Stable metadata copied into proposal/ship authority receipts. The immediate
// and deferred capability arrays are intentionally separate: a Reeve booking
// may commit without HCP, while its follow-on sync still cannot dispatch
// without housecallpro/api_key.
export function authorityMetadataForActionType(actionType: string): ActionAuthorityMetadata {
  const classification = capabilityForActionType(actionType);
  if (classification.kind === 'required') {
    return {
      capabilityClassification: classification.kind,
      requiredCapabilities: [capabilityName(classification.requirement)],
      deferredRequiredCapabilities: [],
    };
  }
  if (classification.kind === 'deferred') {
    return {
      capabilityClassification: classification.kind,
      requiredCapabilities: [],
      deferredActionType: classification.dispatchActionType,
      deferredRequiredCapabilities: [capabilityName(classification.requirement)],
    };
  }
  return {
    capabilityClassification: classification.kind,
    requiredCapabilities: [],
    deferredRequiredCapabilities: [],
  };
}
