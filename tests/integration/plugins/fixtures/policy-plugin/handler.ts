// Integration fixture: a plugin contributing a tenant-policy rule AND its
// value schema. Exercises GAP-5 (the loader must register BOTH, atomically)
// and proves the enabled plugin policy actually REJECTS a violating action at
// ship time instead of being held POLICY_UNAVAILABLE forever.

import { z } from 'zod';
import type { PolicyCheckInput, PolicyViolation } from '../../../../../src/hypervisor/policies.js';
import type { TenantPolicy } from '../../../../../src/persistence/tenant-policies.js';

// Value schema for the plugin policy key. Registered via registerPolicySchema
// by the loader (resolved from this module by the manifest's `schema` ref).
export const schema = z
  .object({ enabled: z.boolean(), maxWidgets: z.number().int().nonnegative() })
  .strict();

// Rejects a send_email_reply whose payload.widgetCount exceeds the configured
// cap. Gated on a plugin-specific field so it only fires for a tenant that has
// THIS plugin policy applied and a matching payload — it cannot disturb other
// tenants' send_email_reply flows in the shared (isolate:false) test process.
export function rule(policy: TenantPolicy, input: PolicyCheckInput): PolicyViolation | null {
  if (policy.value.enabled !== true) return null;
  if (input.actionType !== 'send_email_reply') return null;
  const cap = typeof policy.value.maxWidgets === 'number' ? policy.value.maxWidgets : null;
  if (cap === null) return null;
  const count = input.payload.widgetCount;
  if (typeof count === 'number' && count > cap) {
    return {
      policyKey: 'reeve.testpolicy/max_widget',
      reason: `widgetCount ${count} exceeds the configured cap of ${cap}`,
    };
  }
  return null;
}
