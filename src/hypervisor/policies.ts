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
import {
  type PolicySnapshotEntry,
  type PolicyUnavailableReason,
  policySnapshotHash,
} from './denial-receipts.js';
import { isKnownPolicyKey, validatePolicyValue } from './policy-schema.js';

export interface PolicyViolation {
  readonly policyKey: string;
  readonly reason: string;
}

export interface PolicyCheckInput {
  readonly tenantId: TenantId;
  readonly actionType: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

// GAP-F-021 / F-013: the result of consulting the policy store is one of
// THREE outcomes, not two. The old shape (a violation array) conflated
// "no policy blocked this" with "we couldn't read/trust the policies" —
// both became an empty array → SHIP, i.e. fail-OPEN.
//
//   clean   — the read completed and every active policy was recognized,
//             well-formed, and evaluated. `violations` may be empty
//             (ship-eligible) or non-empty (reject).
//   unavailable — the policy verdict could NOT be trusted: the store read
//             failed, OR an active enabled policy referenced a key with no
//             rule (unknown to this build), OR a persisted value was
//             malformed. The action must NOT ship; the caller QUEUES it
//             (fail-closed). `reason`/`reasonCode` say why.
//
// `snapshotHash` is a deterministic hash of the policy set the verdict was
// computed against — persisted on the denial receipt so the decision is
// reproducible and tamper-evident (GAP-F-016).
export type PolicyCheckResult =
  | {
      readonly kind: 'clean';
      readonly violations: readonly PolicyViolation[];
      readonly snapshotHash: string;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: string;
      readonly reasonCode: PolicyUnavailableReason;
      // Present when the read succeeded but a row was unknown/malformed;
      // absent when the read itself failed.
      readonly snapshotHash?: string;
    };

// Consult the active tenant policies, fail-closed. See PolicyCheckResult.
//
// GAP-F-021: a failed read (listTenantPolicies throws) returns
// `unavailable` (queue), never an empty `clean` (ship).
// GAP-F-013: an active enabled policy whose key has no rule, or whose
// value fails its schema, returns `unavailable` (queue) — an unrecognized
// enabled policy is treated as "we can't evaluate this", not "it doesn't
// apply".
export async function checkPolicies(input: PolicyCheckInput): Promise<PolicyCheckResult> {
  let policies: readonly TenantPolicy[];
  try {
    policies = await listTenantPolicies(input.tenantId);
  } catch (err) {
    // F-021: the store could not be read cleanly. Do NOT treat this as
    // "no policies" — fail closed.
    return {
      kind: 'unavailable',
      reason: `policy store read failed: ${err instanceof Error ? err.message : String(err)}`,
      reasonCode: 'policy_store_read_failed',
    };
  }

  const snapshot: PolicySnapshotEntry[] = policies.map((p) => ({ key: p.key, value: p.value }));
  const snapshotHash = policySnapshotHash(snapshot);

  const violations: PolicyViolation[] = [];
  for (const policy of policies) {
    const enabledState = readEnabledState(policy.value);
    if (enabledState.kind === 'unreadable') {
      return {
        kind: 'unavailable',
        reason: `policy '${policy.key}' has no readable enabled flag; cannot determine whether it applies — failing closed`,
        reasonCode: 'malformed_policy_value',
        snapshotHash,
      };
    }
    // F-013 enforcement: an ENABLED policy we can't recognize or whose
    // value is malformed makes the verdict untrustworthy → unavailable
    // (queue). A DISABLED unknown/malformed policy is inert by the
    // operator's own choice, so it does not block (it can't apply anyway).
    if (enabledState.enabled && !isKnownPolicyKey(policy.key)) {
      return {
        kind: 'unavailable',
        reason: `active policy '${policy.key}' is unknown to this build; cannot evaluate — failing closed`,
        reasonCode: 'unknown_policy_key',
        snapshotHash,
      };
    }
    if (enabledState.enabled) {
      const validation = validatePolicyValue(policy.key, policy.value);
      if (!validation.ok) {
        return {
          kind: 'unavailable',
          reason: `active policy '${policy.key}' has a malformed value; cannot evaluate — failing closed: ${validation.reason}`,
          reasonCode: 'malformed_policy_value',
          snapshotHash,
        };
      }
    }
    const violation = applyRule(policy, input);
    if (violation) violations.push(violation);
  }
  return { kind: 'clean', violations, snapshotHash };
}

function readEnabledState(
  value: unknown,
): { readonly kind: 'readable'; readonly enabled: boolean } | { readonly kind: 'unreadable' } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'unreadable' };
  }
  const enabled = (value as Readonly<Record<string, unknown>>).enabled;
  if (enabled === true || enabled === false) {
    return { kind: 'readable', enabled };
  }
  return { kind: 'unreadable' };
}

// Pure rule dispatch via a registry. Each known policy key maps to a
// rule function that examines the action and returns a violation or
// null. A DISABLED unknown key is inert (forward-compat). An ENABLED
// unknown key is NOT silently ignored: checkPolicies treats it as
// `unavailable` (fail-closed -> queue, GAP-F-013) so an unrecognized
// active brake can never let a guarded action ship.
//
// The registry shape (vs. a switch) keeps each rule's registration
// adjacent to its definition AND becomes the natural extension point
// for plugin-contributed rules when the marketplace SDK arrives
// (task #56, see docs/marketplace-threat-model.md).

export type PolicyRule = (policy: TenantPolicy, input: PolicyCheckInput) => PolicyViolation | null;

const policyRules = new Map<string, PolicyRule>();

// Register a policy rule under its key. Throws on a duplicate key (GAP-4
// collision guard): a plugin silently overwriting the first-party
// refund_max_amount / pricing_min_amount brake is capability-shadowing, so
// we fail loudly at load time. Mirrors registerProjection / registerRole.
// The plugin loader's assertPluginNamespaced additionally rejects
// bare/reserved keys before they reach here.
export function registerPolicyRule(key: string, rule: PolicyRule): void {
  if (policyRules.has(key)) {
    throw new Error(`policies: policy rule for key '${key}' already registered`);
  }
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

// service_area: a DESCRIPTIVE commitment-envelope dimension (set by the
// self-serve onboarding flow). There is no action payload to gate on yet
// — it documents the operator's stated territory for the public profile
// and future scheduler bias. The rule is intentionally inert (never votes
// reject); it exists so the key is registered (parallel to its schema in
// policy-schema.ts), keeping an enabled service_area policy fail-closed-
// CLEAN rather than an unknown-key queue (F-013).
function serviceAreaRule(_policy: TenantPolicy, _input: PolicyCheckInput): PolicyViolation | null {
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
registerPolicyRule('service_area', serviceAreaRule);
