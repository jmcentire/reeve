// Policy-check engine. The hypervisor consults active tenant policies
// on every agent action; if any policy votes reject, the action is
// rejected with the policy's reason. Policies cannot vote ship — they
// are only a brake, never an accelerator.
//
// Rules are functions, keyed by policy key. Value JSON in the DB
// configures thresholds; the function reads the value, examines the
// action payload, and returns a violation or null. The pattern is
// modeled on the permissions tool's git-identity gate: declarative
// from the operator's perspective ("never quote below $200") and
// programmatic from the agent's: the proposal is rejected before it
// ships.
//
// Adding a new rule:
//   1. Write a `<key>Rule(policy, input)` function
//   2. Register it in the `applyRule` switch
//   3. (Optional) teach the operator agent's prompt about the new key
//      so it can suggest it when the operator asks
//
// Rules currently shipped:
//   no_sundays           — value: {enabled: bool}
//                          rejects book_appointment on Sunday
//   pricing_min_amount   — value: {enabled: bool, amountCents: int}
//                          rejects send_quote with payload.amountCents
//                          below the floor
//   refund_max_amount    — value: {enabled: bool, amountCents: int}
//                          rejects issue_refund with payload.amountCents
//                          above the cap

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

// Pure rule dispatch via a registry. Each known policy key maps to a
// rule function that examines the action and returns a violation or
// null. Unknown keys are silently ignored — policies on the wire that
// this version of reeve doesn't recognize are forward compat, not
// failures.
//
// The registry shape (vs. a switch) keeps each rule's registration
// adjacent to its definition AND becomes the natural extension point
// for plugin-contributed rules when the marketplace SDK arrives
// (task #56, see docs/marketplace-threat-model.md).

export type PolicyRule = (policy: TenantPolicy, input: PolicyCheckInput) => PolicyViolation | null;

const policyRules = new Map<string, PolicyRule>();

export function registerPolicyRule(key: string, rule: PolicyRule): void {
  policyRules.set(key, rule);
}

// Exported for tests that want to reset registry state.
export function __test_clearPolicyRules(): void {
  policyRules.clear();
}

function applyRule(policy: TenantPolicy, input: PolicyCheckInput): PolicyViolation | null {
  const rule = policyRules.get(policy.key);
  return rule ? rule(policy, input) : null;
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

// Pricing floor. Rejects send_quote proposals below the configured
// amountCents. Mirrors the apprentice-mode disposition: the agent can
// propose anything, but the operator's pricing rule wins.
//
// Missing or non-numeric payload.amountCents skips the rule; the
// hypervisor's classifier already escalates malformed quotes through
// review-class, and we'd rather under-block than reject on what may
// be a payload-shape mismatch from a future agent.
function pricingMinAmountRule(
  policy: TenantPolicy,
  input: PolicyCheckInput,
): PolicyViolation | null {
  const enabled = readBoolean(policy.value.enabled);
  if (!enabled) return null;
  if (input.actionType !== 'send_quote') return null;
  const floor = readNumber(policy.value.amountCents);
  if (floor === null || floor <= 0) return null;
  const amount = readNumber(input.payload.amountCents);
  if (amount === null) return null;
  if (amount < floor) {
    return {
      policyKey: 'pricing_min_amount',
      reason: `quote ${formatCents(amount)} is below the configured floor of ${formatCents(floor)}`,
    };
  }
  return null;
}

// Refund cap. Rejects issue_refund proposals above the configured
// per-issuance amount. Single-shot cap — does not aggregate across
// issuances; a daily-cap rule would be a separate key.
function refundMaxAmountRule(
  policy: TenantPolicy,
  input: PolicyCheckInput,
): PolicyViolation | null {
  const enabled = readBoolean(policy.value.enabled);
  if (!enabled) return null;
  if (input.actionType !== 'issue_refund') return null;
  const cap = readNumber(policy.value.amountCents);
  // amountCents=0 is a meaningful threshold ('block all positive refunds'),
  // not a no-op. Only skip on null/negative; let the rule body run for
  // cap=0 so any positive refund is rejected.
  if (cap === null || cap < 0) return null;
  const amount = readNumber(input.payload.amountCents);
  if (amount === null) return null;
  if (amount > cap) {
    return {
      policyKey: 'refund_max_amount',
      reason: `refund ${formatCents(amount)} is above the configured cap of ${formatCents(cap)}`,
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

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

// Cents → display string for human-readable rejection reasons. Two
// decimal places, no currency symbol — the policy is currency-agnostic
// and the tenant's locale isn't in scope here.
function formatCents(cents: number): string {
  const dollars = cents / 100;
  return dollars.toFixed(2);
}

// First-party policy rules registered at module load. New rules add a
// function above and a registerPolicyRule call here; the operator
// agent's prompt at src/agents/prompts/operator.md documents which
// keys are known to the system.
registerPolicyRule('no_sundays', noSundaysRule);
registerPolicyRule('pricing_min_amount', pricingMinAmountRule);
registerPolicyRule('refund_max_amount', refundMaxAmountRule);
