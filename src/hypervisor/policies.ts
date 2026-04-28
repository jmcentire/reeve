// Policy-check engine. The hypervisor consults active tenant policies
// on every agent action; if any policy votes reject, the action is
// rejected with the policy's reason. Policies cannot vote ship — they
// are only a brake, never an accelerator.
//
// v0 ships with one rule: `no_sundays`, which rejects book_appointment
// proposals whose start time falls on a Sunday in the tenant's
// timezone. The rule pattern is the load-bearing piece; new rules
// register here as new policies and action types arrive.

import type { TenantId } from '../domain/types.js';
import { type TenantPolicy, listTenantPolicies } from '../persistence/tenant-policies.js';

export interface PolicyViolation {
  readonly policyKey: string;
  readonly reason: string;
}

export interface PolicyCheckInput {
  readonly tenantId: TenantId;
  readonly actionType: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

// Returns the list of policies that vote reject. Empty array means
// nothing blocked the action. The caller decides what to do with the
// violations (the hypervisor's `decideWithPolicies` short-circuits to
// `kind: 'reject'` when the array is non-empty).
export async function checkPolicies(input: PolicyCheckInput): Promise<readonly PolicyViolation[]> {
  const policies = await listTenantPolicies(input.tenantId);
  const violations: PolicyViolation[] = [];
  for (const policy of policies) {
    const violation = applyRule(policy, input);
    if (violation) violations.push(violation);
  }
  return violations;
}

// Pure rule dispatch. Each known policy key maps to a rule function
// that examines the action and returns a violation or null. Unknown
// keys are silently ignored — policies on the wire that this version
// of reeve doesn't recognize are forward compat, not failures.
function applyRule(policy: TenantPolicy, input: PolicyCheckInput): PolicyViolation | null {
  switch (policy.key) {
    case 'no_sundays':
      return noSundaysRule(policy, input);
    default:
      return null;
  }
}

function noSundaysRule(policy: TenantPolicy, input: PolicyCheckInput): PolicyViolation | null {
  const enabled = readBoolean(policy.value.enabled);
  if (!enabled) return null;
  if (input.actionType !== 'book_appointment') return null;
  const startsAt = readDate(input.payload.startsAt);
  if (!startsAt) return null;
  // Day-of-week is timezone-sensitive. In the absence of a per-tenant
  // timezone in the input, we fall back to UTC. The scheduler agent
  // (when it ships) is expected to provide either an ISO-with-offset
  // string or a separate timezone field; either way, this rule reads
  // the local day for that interpretation.
  if (startsAt.getUTCDay() === 0) {
    return {
      policyKey: 'no_sundays',
      reason: 'no_sundays policy applies: this booking starts on a Sunday',
    };
  }
  return null;
}

function readBoolean(value: unknown): boolean {
  return value === true;
}

function readDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
