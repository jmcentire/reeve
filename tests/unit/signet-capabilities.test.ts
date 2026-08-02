// Pure capability-map tests (GAP-F-001 + deny-by-default follow-up). No
// I/O — the map is pure data and a pure lookup. Asserts the
// vendor/credentialKey pairs match the adapters the outbound shipper
// actually uses, that internal / no-side-effect action types require no
// capability, and — critically — that an UNCLASSIFIED action type
// resolves to 'unknown' (which the preflight denies, fail closed).

import { describe, expect, it } from 'vitest';
import {
  authorityMetadataForActionType,
  capabilityForActionType,
} from '../../src/signet/capabilities.js';

describe('capabilityForActionType', () => {
  it('gates email sends on the tenant Google OAuth access token (refresh-aware)', () => {
    for (const actionType of [
      'send_email_reply',
      'send_appointment_confirmation',
      'send_faq_reply',
      'send_quote',
      'send_payment_reminder',
    ]) {
      const classification = capabilityForActionType(actionType);
      expect(classification).toEqual({
        kind: 'required',
        requirement: {
          vendor: 'google',
          credentialKey: 'oauth_access_token',
          expiryRecoverable: true,
          // GAP-F-001 follow-up #2: the refresh path needs this present
          // before an expired access token may be honored.
          refreshCredentialKey: 'oauth_refresh_token',
        },
      });
    }
  });

  it('gates SMS sends on the tenant Telnyx sender number', () => {
    expect(capabilityForActionType('send_sms_reply')).toEqual({
      kind: 'required',
      requirement: { vendor: 'telnyx', credentialKey: 'sender_number' },
    });
  });

  it('gates FSM booking-sync on the tenant Housecall Pro API key', () => {
    expect(capabilityForActionType('sync_booking_to_fsm')).toEqual({
      kind: 'required',
      requirement: { vendor: 'housecallpro', credentialKey: 'api_key' },
    });
  });

  it('surfaces book_appointment external reach as a separately governed deferred capability', () => {
    expect(capabilityForActionType('book_appointment')).toEqual({
      kind: 'deferred',
      dispatchActionType: 'sync_booking_to_fsm',
      requirement: { vendor: 'housecallpro', credentialKey: 'api_key' },
    });
    expect(authorityMetadataForActionType('book_appointment')).toEqual({
      capabilityClassification: 'deferred',
      requiredCapabilities: [],
      deferredActionType: 'sync_booking_to_fsm',
      deferredRequiredCapabilities: ['housecallpro/api_key'],
    });
  });

  it('requires no capability for internal / no-side-effect action types', () => {
    for (const actionType of [
      'flag_for_human_review',
      'set_tenant_policy',
      'access_request',
      'propose_pricing_model',
      'reschedule_appointment',
      'cancel_appointment',
      'propose_supply_pickup_run',
      'request_appointment',
    ]) {
      expect(capabilityForActionType(actionType)).toEqual({ kind: 'none' });
    }
  });

  it('classifies declared-but-unhandled action types as none (no live side effect)', () => {
    // These are in DEFAULT_REVIEW_CLASS but have no shipper handler yet,
    // so they cannot ship today. They must still be EXPLICITLY classified
    // (not 'unknown') so they are not denied as unrecognized — and the
    // capabilities.ts comment requires moving any vendor-touching one into
    // CAPABILITY_MAP when its handler lands.
    for (const actionType of [
      'issue_refund',
      'reply_to_dispute',
      'close_account',
      'export_data',
      'grant_capability',
    ]) {
      expect(capabilityForActionType(actionType)).toEqual({ kind: 'none' });
    }
  });

  it('DENY-BY-DEFAULT: an unclassified action type resolves to unknown', () => {
    // The whole point of the follow-up: a new/plugin/typo action type
    // that this build does not classify must NOT fall through to allowed.
    expect(capabilityForActionType('totally_unknown_action')).toEqual({ kind: 'unknown' });
    expect(capabilityForActionType('')).toEqual({ kind: 'unknown' });
    expect(capabilityForActionType('send_email_replyy')).toEqual({ kind: 'unknown' });
  });
});
