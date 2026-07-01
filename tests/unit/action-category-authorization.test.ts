// P1: close the authorization-isolation fail-open (GAP-3, DeepSec
// 5db51833fa48). actionCategoryFor used to return 'work' — the MOST
// permissive category — for any unrecognized action type, so an apprentice
// could view and approve a plugin's money-moving action in the review
// queue. It now fails CLOSED to 'unclassified' (owner-only), symmetric with
// the hypervisor's 'sensitive' review-class fallback. Every first-party
// type must still resolve to its intended category FROM THE REGISTRY, never
// the fallback.

import { afterEach, describe, expect, it } from 'vitest';
import {
  type ActionCategory,
  UNCLASSIFIED_ACTION_CATEGORY,
  __test_clearActionCategoryOverlay,
  actionCategoryFor,
  canDecideOnAction,
  canViewActionForRole,
  registerActionCategory,
} from '../../src/domain/operator-authority.js';
import type { OperatorRole } from '../../src/domain/types.js';

const NON_OWNER_NON_READONLY: readonly OperatorRole[] = ['apprentice', 'journeyman', 'bookkeeper'];

// The authoritative first-party action_type → category expectation. Mirrors
// the sets in operator-authority.ts; every entry must resolve from the
// registry, and NONE may fall through to 'unclassified'.
const FIRST_PARTY_EXPECTED: Readonly<Record<string, ActionCategory>> = {
  send_email_reply: 'work',
  send_sms_reply: 'work',
  send_appointment_confirmation: 'work',
  send_faq_reply: 'work',
  book_appointment: 'work',
  reschedule_appointment: 'work',
  cancel_appointment: 'work',
  propose_supply_pickup_run: 'work',
  flag_for_human_review: 'work',
  request_appointment: 'work',
  sync_booking_to_fsm: 'work',
  issue_refund: 'financial',
  reply_to_dispute: 'financial',
  send_payment_reminder: 'financial',
  send_quote: 'financial',
  propose_pricing_model: 'financial',
  set_tenant_policy: 'policy',
  access_request: 'data_access',
  close_account: 'restricted_op',
  export_data: 'restricted_op',
  grant_capability: 'restricted_op',
};

describe('actionCategoryFor — fail-closed default', () => {
  it('resolves an unknown / plugin action type to the fail-closed unclassified category', () => {
    expect(actionCategoryFor('acme.foo/wire_transfer')).toBe('unclassified');
    expect(UNCLASSIFIED_ACTION_CATEGORY).toBe('unclassified');
  });

  it('does NOT fall back to the permissive work category (the old bug)', () => {
    expect(actionCategoryFor('acme.foo/wire_transfer')).not.toBe('work');
    expect(actionCategoryFor('totally_unknown_type')).not.toBe('work');
  });
});

describe('actionCategoryFor — first-party types resolve from the registry', () => {
  it('maps every first-party action type to its intended category (never unclassified)', () => {
    for (const [type, expected] of Object.entries(FIRST_PARTY_EXPECTED)) {
      const actual = actionCategoryFor(type);
      expect(actual, `${type} should be ${expected}`).toBe(expected);
      expect(actual, `${type} must not fall through to the fail-closed default`).not.toBe(
        'unclassified',
      );
    }
  });
});

describe('unclassified action authorization — owner-only', () => {
  const unclassified = 'acme.foo/dangerous_transfer';

  it('is viewable by owner and read_only only', () => {
    expect(canViewActionForRole('owner', unclassified, {})).toBe(true);
    expect(canViewActionForRole('read_only', unclassified, {})).toBe(true);
    for (const role of NON_OWNER_NON_READONLY) {
      expect(canViewActionForRole(role, unclassified, {}), `${role} must not view`).toBe(false);
    }
  });

  it('is decidable by owner only (read_only may view but never decide)', () => {
    expect(canDecideOnAction('owner', unclassified, {})).toBe(true);
    expect(canDecideOnAction('read_only', unclassified, {})).toBe(false);
    for (const role of NON_OWNER_NON_READONLY) {
      expect(canDecideOnAction(role, unclassified, {}), `${role} must not decide`).toBe(false);
    }
  });

  it('adversarial: an apprentice can reach neither view nor decide on a restricted plugin action', () => {
    expect(canViewActionForRole('apprentice', unclassified, {})).toBe(false);
    expect(canDecideOnAction('apprentice', unclassified, {})).toBe(false);
  });
});

describe('first-party financial/restricted types stay gated from apprentice (regression)', () => {
  it('apprentice cannot view or decide on financial or restricted-op first-party actions', () => {
    for (const type of ['issue_refund', 'send_quote', 'close_account', 'grant_capability']) {
      expect(canViewActionForRole('apprentice', type, {}), `${type} view`).toBe(false);
      expect(canDecideOnAction('apprentice', type, {}), `${type} decide`).toBe(false);
    }
  });
});

describe('registerActionCategory — a plugin can opt into a non-default category', () => {
  afterEach(() => {
    __test_clearActionCategoryOverlay();
  });

  it('a plugin action registered as financial is viewable/decidable per that category', () => {
    __test_clearActionCategoryOverlay();
    const type = 'acme.billing/apply_credit';
    // Before registration: fail-closed, owner-only.
    expect(canViewActionForRole('bookkeeper', type, {})).toBe(false);

    registerActionCategory(type, 'financial');
    expect(actionCategoryFor(type)).toBe('financial');
    // Bookkeeper decides on financial; apprentice still cannot.
    expect(canViewActionForRole('bookkeeper', type, {})).toBe(true);
    expect(canDecideOnAction('bookkeeper', type, {})).toBe(true);
    expect(canViewActionForRole('apprentice', type, {})).toBe(false);
    expect(canDecideOnAction('apprentice', type, {})).toBe(false);
  });
});
