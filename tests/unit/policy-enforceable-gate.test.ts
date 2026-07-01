// GAP-5 / SEQ11 registry-split: the enforcement gate requires BOTH a
// registered SCHEMA and a registered RULE. A schema-only key is 'known' and
// its value would validate, yet applyRule returns null — the enabled brake
// silently no-ops (fail-open). isEnforceablePolicyKey must treat such a key
// as NOT enforceable so checkPolicies fails it closed with a distinct reason.
//
// This is the pure-logic half of the P2 exit; the end-to-end "checkPolicies
// returns unavailable with reason policy_rule_unavailable" is asserted in the
// integration suite (real Postgres).

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { hasPolicyRule, isEnforceablePolicyKey } from '../../src/hypervisor/policies.js';
import {
  __test_resetPolicySchemas,
  isKnownPolicyKey,
  registerPolicySchema,
} from '../../src/hypervisor/policy-schema.js';

const SCHEMA_ONLY_KEY = 'reeve.gap5probe/schema_only';

afterEach(() => {
  // Restores the first-party seed and drops this test's probe schema. The
  // rule registry is never touched here (we only ever register a schema),
  // so no first-party rule can be lost.
  __test_resetPolicySchemas();
});

describe('isEnforceablePolicyKey — schema+rule pairing gate', () => {
  it('a schema-only key is KNOWN but NOT enforceable (would no-op at applyRule)', () => {
    registerPolicySchema(SCHEMA_ONLY_KEY, z.object({ enabled: z.boolean() }).strict());
    expect(isKnownPolicyKey(SCHEMA_ONLY_KEY)).toBe(true); // schema present
    expect(hasPolicyRule(SCHEMA_ONLY_KEY)).toBe(false); // no rule
    expect(isEnforceablePolicyKey(SCHEMA_ONLY_KEY)).toBe(false); // → fail-closed
  });

  it('a totally-unknown key is neither known nor enforceable', () => {
    expect(isKnownPolicyKey('reeve.gap5probe/never_registered')).toBe(false);
    expect(isEnforceablePolicyKey('reeve.gap5probe/never_registered')).toBe(false);
  });

  it('first-party keys register BOTH a schema and a rule → enforceable', () => {
    for (const key of ['no_sundays', 'pricing_min_amount', 'refund_max_amount', 'service_area']) {
      expect(isKnownPolicyKey(key)).toBe(true);
      expect(hasPolicyRule(key)).toBe(true);
      expect(isEnforceablePolicyKey(key)).toBe(true);
    }
  });
});
