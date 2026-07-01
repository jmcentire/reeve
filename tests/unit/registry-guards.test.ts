// P0 collision + namespace guards. Every low-level registry
// (registerActionTypeReviewClass, registerPolicyRule,
// registerActionHandler, registerPolicySchema) plus the operator-authority
// category registry must THROW on a duplicate key rather than silently
// overwrite — otherwise a later-loaded plugin can shadow a first-party
// capability. The namespace guard (assertPluginNamespaced) is the paired
// pure-function defense that stops a plugin from ever contributing a
// bare/reserved string.

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  __test_clearActionCategoryOverlay,
  registerActionCategory,
} from '../../src/domain/operator-authority.js';
import { registerPolicyRule } from '../../src/hypervisor/policies.js';
import { registerPolicySchema } from '../../src/hypervisor/policy-schema.js';
import {
  __test_clearReviewClassOverlay,
  registerActionTypeReviewClass,
} from '../../src/hypervisor/review-classes.js';
import { registerActionHandler } from '../../src/jobs/outbound-action.js';
import { PluginLoadError } from '../../src/plugins/errors.js';
import { assertPluginNamespaced } from '../../src/plugins/namespace.js';

describe('assertPluginNamespaced', () => {
  it('accepts a string namespaced under the plugin id', () => {
    expect(() => assertPluginNamespaced('reeve.tcpa', 'reeve.tcpa/consent_required')).not.toThrow();
    expect(() =>
      assertPluginNamespaced('acme.foo', 'acme.foo/some_rule', 'policy key'),
    ).not.toThrow();
  });

  it('rejects a bare first-party string (reserved)', () => {
    expect(() => assertPluginNamespaced('reeve.tcpa', 'issue_refund')).toThrow(PluginLoadError);
    expect(() => assertPluginNamespaced('reeve.tcpa', 'send_email_reply')).toThrow(/namespaced/);
    expect(() => assertPluginNamespaced('reeve.tcpa', 'no_sundays', 'policy key')).toThrow(
      PluginLoadError,
    );
  });

  it('rejects a bare non-reserved string', () => {
    expect(() => assertPluginNamespaced('reeve.tcpa', 'arbitrary_new_type')).toThrow(
      PluginLoadError,
    );
  });

  it("rejects a string namespaced under a DIFFERENT plugin's id", () => {
    expect(() => assertPluginNamespaced('reeve.tcpa', 'acme.evil/issue_refund')).toThrow(
      PluginLoadError,
    );
  });

  it('rejects an empty name after the namespace prefix', () => {
    expect(() => assertPluginNamespaced('reeve.tcpa', 'reeve.tcpa/')).toThrow(/empty name/);
  });
});

describe('registerActionTypeReviewClass — duplicate guard', () => {
  afterEach(() => {
    // Safe: first-party review classes live in DEFAULT_REVIEW_CLASS, not
    // the overlay, so clearing the overlay only drops this test's probe.
    __test_clearReviewClassOverlay();
  });

  it('throws when the same action type is registered twice', () => {
    __test_clearReviewClassOverlay();
    registerActionTypeReviewClass('reeve.testguard/probe', 'sensitive');
    expect(() => registerActionTypeReviewClass('reeve.testguard/probe', 'routine')).toThrow(
      /already registered/,
    );
  });
});

describe('registerPolicyRule — duplicate guard', () => {
  it('throws when re-registering an already-registered (first-party) key', () => {
    // no_sundays is registered at module load; re-registering must throw
    // rather than silently overwrite the first-party rule.
    expect(() => registerPolicyRule('no_sundays', () => null)).toThrow(/already registered/);
  });
});

describe('registerActionHandler — duplicate guard', () => {
  it('throws when re-registering an already-registered (first-party) type', () => {
    expect(() =>
      registerActionHandler('send_email_reply', async () => ({ kind: 'shipped' })),
    ).toThrow(/already registered/);
  });
});

describe('registerPolicySchema — duplicate guard', () => {
  it('throws when re-registering an already-seeded first-party key', () => {
    expect(() => registerPolicySchema('no_sundays', z.object({ enabled: z.boolean() }))).toThrow(
      /already registered/,
    );
  });
});

describe('registerActionCategory — duplicate + reserved guard', () => {
  afterEach(() => {
    __test_clearActionCategoryOverlay();
  });

  it('throws when overriding a reserved first-party action type', () => {
    expect(() => registerActionCategory('issue_refund', 'work')).toThrow(/reserved first-party/);
  });

  it('throws when the same plugin action type is registered twice', () => {
    __test_clearActionCategoryOverlay();
    registerActionCategory('acme.foo/custom_action', 'financial');
    expect(() => registerActionCategory('acme.foo/custom_action', 'work')).toThrow(
      /already registered/,
    );
  });
});
