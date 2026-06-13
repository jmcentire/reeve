// Pure capability-map tests (GAP-F-001). No I/O — the map is pure data
// and a pure lookup. Asserts the vendor/credentialKey pairs match the
// adapters the outbound shipper actually uses, and that internal /
// no-side-effect action types require no capability.

import { describe, expect, it } from 'vitest';
import { capabilityForActionType } from '../../src/signet/capabilities.js';

describe('capabilityForActionType', () => {
  it('gates email sends on the tenant Google OAuth access token', () => {
    for (const actionType of [
      'send_email_reply',
      'send_appointment_confirmation',
      'send_faq_reply',
      'send_quote',
      'send_payment_reminder',
    ]) {
      const req = capabilityForActionType(actionType);
      expect(req).toEqual({
        vendor: 'google',
        credentialKey: 'oauth_access_token',
        expiryRecoverable: true,
      });
    }
  });

  it('gates SMS sends on the tenant Telnyx sender number', () => {
    const req = capabilityForActionType('send_sms_reply');
    expect(req).toEqual({ vendor: 'telnyx', credentialKey: 'sender_number' });
  });

  it('requires no capability for internal / no-side-effect action types', () => {
    for (const actionType of [
      'flag_for_human_review',
      'set_tenant_policy',
      'access_request',
      'propose_pricing_model',
      'book_appointment',
      'reschedule_appointment',
      'cancel_appointment',
      'propose_supply_pickup_run',
    ]) {
      expect(capabilityForActionType(actionType)).toBeNull();
    }
  });

  it('requires no capability for an unknown action type (no map entry)', () => {
    expect(capabilityForActionType('totally_unknown_action')).toBeNull();
  });
});
