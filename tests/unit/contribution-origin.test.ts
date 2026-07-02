// Unit tests for the pure contribution-origin registry (factory plan Phase 5 /
// gap 7). Proves the behavior-preserving default (unrecorded ⇒ first-party ⇒
// all-tenant), the fail-closed plugin rule, the combined action-type origin,
// and the conflict guard — all with NO I/O.

import { afterEach, describe, expect, it } from 'vitest';
import {
  ContributionOriginConflictError,
  FIRST_PARTY_ORIGIN,
  __test_clearContributionOrigins,
  actionTypeAppliesForEnabledSet,
  actionTypeOrigin,
  contributionAppliesForEnabledSet,
  contributionOriginFor,
  isFirstPartyOrigin,
  recordContributionOrigin,
} from '../../src/domain/contribution-origin.ts';

afterEach(() => {
  __test_clearContributionOrigins();
});

describe('contribution-origin: behavior-preserving default', () => {
  it('an UNRECORDED contribution resolves to first-party (all-tenant)', () => {
    // This is the crux of behavior preservation: with nothing tagged (today's
    // fleet state), every lookup is first-party.
    expect(contributionOriginFor('action-handler', 'send_email_reply')).toBe(FIRST_PARTY_ORIGIN);
    expect(contributionOriginFor('review-class', 'issue_refund')).toBe(FIRST_PARTY_ORIGIN);
    expect(actionTypeOrigin('send_email_reply')).toBe(FIRST_PARTY_ORIGIN);
    expect(isFirstPartyOrigin(actionTypeOrigin('anything_at_all'))).toBe(true);
  });

  it('a first-party contribution ALWAYS applies, regardless of enabled set', () => {
    recordContributionOrigin('action-handler', 'send_email_reply', FIRST_PARTY_ORIGIN);
    expect(actionTypeAppliesForEnabledSet('send_email_reply', new Set())).toBe(true);
    expect(actionTypeAppliesForEnabledSet('send_email_reply', new Set(['acme.foo']))).toBe(true);
    // Unrecorded types (default first-party) apply for the empty set too.
    expect(actionTypeAppliesForEnabledSet('unregistered_type', new Set())).toBe(true);
  });
});

describe('contribution-origin: fail-closed plugin scoping', () => {
  it('a plugin contribution applies ONLY when the plugin is in the enabled set', () => {
    recordContributionOrigin('action-handler', 'acme.foo/do_thing', 'acme.foo');
    expect(actionTypeOrigin('acme.foo/do_thing')).toBe('acme.foo');
    // No enablement → not applied (fail-closed for plugins).
    expect(actionTypeAppliesForEnabledSet('acme.foo/do_thing', new Set())).toBe(false);
    // Enabled → applied.
    expect(actionTypeAppliesForEnabledSet('acme.foo/do_thing', new Set(['acme.foo']))).toBe(true);
    // A DIFFERENT enabled plugin does not unlock it.
    expect(actionTypeAppliesForEnabledSet('acme.foo/do_thing', new Set(['acme.bar']))).toBe(false);
  });

  it('the pure decision matches the contribution rule', () => {
    expect(contributionAppliesForEnabledSet(FIRST_PARTY_ORIGIN, new Set())).toBe(true);
    expect(contributionAppliesForEnabledSet('acme.p', new Set())).toBe(false);
    expect(contributionAppliesForEnabledSet('acme.p', new Set(['acme.p']))).toBe(true);
  });
});

describe('contribution-origin: combined action-type origin (fail-closed)', () => {
  it('a plugin origin in EITHER surface makes the action type plugin-scoped', () => {
    // Only the review-class surface tagged (handler surface first-party):
    recordContributionOrigin('review-class', 'acme.foo/half', 'acme.foo');
    expect(actionTypeOrigin('acme.foo/half')).toBe('acme.foo');
    expect(actionTypeAppliesForEnabledSet('acme.foo/half', new Set())).toBe(false);
  });

  it('the handler surface wins when both are plugin (dispatch authority)', () => {
    recordContributionOrigin('action-handler', 'acme.foo/both', 'acme.foo');
    recordContributionOrigin('review-class', 'acme.foo/both', 'acme.foo');
    expect(actionTypeOrigin('acme.foo/both')).toBe('acme.foo');
  });
});

describe('contribution-origin: idempotency + conflict guard', () => {
  it('re-recording the SAME origin is idempotent (a plugin type is tagged twice)', () => {
    recordContributionOrigin('action-handler', 'acme.foo/x', 'acme.foo');
    expect(() =>
      recordContributionOrigin('action-handler', 'acme.foo/x', 'acme.foo'),
    ).not.toThrow();
    expect(contributionOriginFor('action-handler', 'acme.foo/x')).toBe('acme.foo');
  });

  it('re-recording a CONFLICTING origin throws (two owners for one contribution)', () => {
    recordContributionOrigin('action-handler', 'acme.foo/x', 'acme.foo');
    expect(() => recordContributionOrigin('action-handler', 'acme.foo/x', 'acme.bar')).toThrow(
      ContributionOriginConflictError,
    );
  });

  it('surfaces are independent; a per-surface clear leaves others intact', () => {
    recordContributionOrigin('action-handler', 'acme.foo/x', 'acme.foo');
    recordContributionOrigin('policy-rule', 'acme.foo/rule', 'acme.foo');
    __test_clearContributionOrigins('action-handler');
    expect(contributionOriginFor('action-handler', 'acme.foo/x')).toBe(FIRST_PARTY_ORIGIN);
    expect(contributionOriginFor('policy-rule', 'acme.foo/rule')).toBe('acme.foo');
  });
});
