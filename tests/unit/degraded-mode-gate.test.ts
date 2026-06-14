// F-008 degraded-mode matrix (83c2f89aff5d). Proves the action-risk-class x
// required-governance intersection replaces the old blanket override: an
// unhealthy component gates ONLY the actions that require it, autonomous ships
// are gated where human-directed ones are not.

import { describe, expect, it } from 'vitest';
import {
  ACTION_GOVERNANCE,
  degradedModeGate,
  governanceForActionType,
} from '../../src/hypervisor/degraded-mode-gate.js';
import { DEFAULT_REVIEW_CLASS } from '../../src/hypervisor/review-classes.js';

describe('F-008 action governance metadata', () => {
  it('classifies every known ActionType (exhaustive over DEFAULT_REVIEW_CLASS)', () => {
    for (const actionType of Object.keys(DEFAULT_REVIEW_CLASS)) {
      const g = governanceForActionType(actionType);
      expect(g, `missing governance for ${actionType}`).toBeDefined();
      expect(['reversible', 'irreversible']).toContain(g.riskClass);
      expect(Object.hasOwn(ACTION_GOVERNANCE, actionType)).toBe(true);
    }
  });

  it('external sends + refunds + FSM sync are irreversible (require tessera)', () => {
    for (const t of [
      'send_email_reply',
      'send_sms_reply',
      'send_quote',
      'send_payment_reminder',
      'issue_refund',
      'sync_booking_to_fsm',
    ]) {
      const g = governanceForActionType(t);
      expect(g.riskClass, t).toBe('irreversible');
      expect(g.requiredGovernance).toContain('tessera');
    }
  });

  it('internal/reversible actions require no governance dependency', () => {
    for (const t of [
      'book_appointment',
      'reschedule_appointment',
      'cancel_appointment',
      'set_tenant_policy',
      'flag_for_human_review',
    ]) {
      const g = governanceForActionType(t);
      expect(g.riskClass, t).toBe('reversible');
      expect(g.requiredGovernance).toHaveLength(0);
    }
  });

  it('fails safe: an unknown action type is treated as irreversible', () => {
    expect(governanceForActionType('totally_unknown_action').riskClass).toBe('irreversible');
  });
});

describe('F-008 degradedModeGate matrix', () => {
  const irreversibleAuto = { actionType: 'send_email_reply', autoShipped: true };
  const irreversibleOperator = { actionType: 'send_email_reply', autoShipped: false };
  const reversibleAuto = { actionType: 'book_appointment', autoShipped: true };
  const reversibleOperator = { actionType: 'book_appointment', autoShipped: false };
  const all = [irreversibleAuto, irreversibleOperator, reversibleAuto, reversibleOperator];

  it('safe + baton-paused + classification-fail-closed allow everything at the shipper', () => {
    for (const mode of ['safe', 'baton-paused', 'classification-fail-closed']) {
      for (const a of all) {
        expect(degradedModeGate({ mode, stale: false, ...a }), `${mode}/${a.actionType}`).toBe(
          'allow',
        );
      }
    }
  });

  it('emergency-readonly and a stale aggregator are TOTAL blocks (defer everything)', () => {
    for (const a of all) {
      expect(degradedModeGate({ mode: 'emergency-readonly', stale: false, ...a })).toBe('defer');
      expect(degradedModeGate({ mode: 'safe', stale: true, ...a })).toBe('defer');
    }
  });

  it('manual-only constrains AUTONOMY only: defers autonomous, allows operator-approved (fix a)', () => {
    expect(degradedModeGate({ mode: 'manual-only', stale: false, ...irreversibleAuto })).toBe(
      'defer',
    );
    expect(degradedModeGate({ mode: 'manual-only', stale: false, ...reversibleAuto })).toBe(
      'defer',
    );
    // The incident-communication path: an operator-approved send still ships.
    expect(degradedModeGate({ mode: 'manual-only', stale: false, ...irreversibleOperator })).toBe(
      'allow',
    );
    expect(degradedModeGate({ mode: 'manual-only', stale: false, ...reversibleOperator })).toBe(
      'allow',
    );
  });

  it('audit-degraded defers tessera-requiring (irreversible) actions, allows reversible (fix b)', () => {
    // Irreversible (requires the audit chain) → defer regardless of provenance.
    expect(degradedModeGate({ mode: 'audit-degraded', stale: false, ...irreversibleAuto })).toBe(
      'defer',
    );
    expect(
      degradedModeGate({ mode: 'audit-degraded', stale: false, ...irreversibleOperator }),
    ).toBe('defer');
    // Reversible (no audit dependency) → allow, even autonomous.
    expect(degradedModeGate({ mode: 'audit-degraded', stale: false, ...reversibleAuto })).toBe(
      'allow',
    );
    expect(degradedModeGate({ mode: 'audit-degraded', stale: false, ...reversibleOperator })).toBe(
      'allow',
    );
  });
});
