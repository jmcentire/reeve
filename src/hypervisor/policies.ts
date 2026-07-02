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

import {
  type ContributionOrigin,
  FIRST_PARTY_ORIGIN,
  __test_clearContributionOrigins,
  recordContributionOrigin,
} from '../domain/contribution-origin.js';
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
    if (enabledState.enabled) {
      // GAP-5 / SEQ11: enforceability requires BOTH a registered SCHEMA
      // (isKnownPolicyKey) AND a registered RULE (hasPolicyRule). The two
      // registries can diverge: a schema-only key is 'known' and its value
      // validates, yet applyRule returns null → the enabled brake silently
      // no-ops (fail-open). Distinguish the two failures so the receipt is
      // legible, and fail closed on both.
      if (!isKnownPolicyKey(policy.key)) {
        return {
          kind: 'unavailable',
          reason: `active policy '${policy.key}' is unknown to this build; cannot evaluate — failing closed`,
          reasonCode: 'unknown_policy_key',
          snapshotHash,
        };
      }
      if (!hasPolicyRule(policy.key)) {
        return {
          kind: 'unavailable',
          reason: `active policy '${policy.key}' has a value schema but no enforcement rule registered in this build; it would silently no-op — failing closed`,
          reasonCode: 'policy_rule_unavailable',
          snapshotHash,
        };
      }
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
export function registerPolicyRule(
  key: string,
  rule: PolicyRule,
  // GAP-7: origin of the rule. First-party rules default to first-party =
  // all-tenant; the plugin loader passes the plugin id. Recorded for the
  // deferred per-tenant policy-scoping follow-up (checkPolicies is not yet
  // wired — see the tenant-scope residual note); a plugin policy rule has no
  // effect for a tenant that never enabled the plugin, because it takes a
  // per-tenant tenant_policies row to activate a key, and an orphan active key
  // whose rule is scoped-out fails closed to `unavailable` (queue).
  origin: ContributionOrigin = FIRST_PARTY_ORIGIN,
): void {
  if (policyRules.has(key)) {
    throw new Error(`policies: policy rule for key '${key}' already registered`);
  }
  policyRules.set(key, rule);
  recordContributionOrigin('policy-rule', key, origin);
}

// Exported for tests that want to reset registry state.
export function __test_clearPolicyRules(): void {
  policyRules.clear();
  __test_clearContributionOrigins('policy-rule');
}

// Whether an enforcement RULE is registered for this key. Paired with
// isKnownPolicyKey (which is keyed on the separate SCHEMA registry) to
// answer isEnforceablePolicyKey. GAP-5 / SEQ11: the two registries are
// distinct and can diverge, so both must be consulted.
export function hasPolicyRule(key: string): boolean {
  return policyRules.has(key);
}

// A key is ENFORCEABLE iff this build has BOTH a value schema for it (so an
// enabled policy's value can be validated) AND a rule for it (so applyRule
// actually evaluates the action). A schema-only key is NOT enforceable — it
// would validate and then no-op, which is the F-013 fail-open. checkPolicies
// treats a schema-only enabled policy as `unavailable` (queue) rather than
// silently shipping.
export function isEnforceablePolicyKey(key: string): boolean {
  return isKnownPolicyKey(key) && hasPolicyRule(key);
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
// SEQ11 (cc0d60cac354): a PRESENT-but-non-numeric payload.amountCents (e.g.
// the JSON string "7000") is NOT "absent" — treating it as absent let a
// stringified amount slip past the floor entirely (fail-open). It is now a
// VIOLATION: we cannot confirm the quote meets the floor, so we reject
// (fail-closed). A genuinely ABSENT amount (undefined/null) still skips —
// there is no quote figure to compare, and we under-block on a payload with
// no amount rather than reject a shape we don't recognize. (The old comment
// here claimed the classifier already escalates non-numeric amounts through
// review-class; it did the opposite — see classifier.ts.)
function pricingMinAmountRule(
  policy: TenantPolicy,
  input: PolicyCheckInput,
): PolicyViolation | null {
  const enabled = readBoolean(policy.value.enabled);
  if (!enabled) return null;
  if (input.actionType !== 'send_quote') return null;
  const floor = readNumber(policy.value.amountCents);
  if (floor === null || floor <= 0) return null;
  const raw = input.payload.amountCents;
  if (presentButUnparseable(raw)) {
    return {
      policyKey: 'pricing_min_amount',
      reason: `quote amountCents is present but not a numeric value; cannot confirm it meets the configured floor of ${formatCents(floor)} — rejected`,
    };
  }
  const amount = readNumber(raw);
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
  const raw = input.payload.amountCents;
  // SEQ11: a present-but-non-numeric refund amount is the dangerous case —
  // we cannot confirm it is within the cap, so reject (fail-closed) rather
  // than treat it as absent and let it through.
  if (presentButUnparseable(raw)) {
    return {
      policyKey: 'refund_max_amount',
      reason: `refund amountCents is present but not a numeric value; cannot confirm it is within the configured cap of ${formatCents(cap)} — rejected`,
    };
  }
  const amount = readNumber(raw);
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

// SEQ11 fail-open guard. A payload value that is PRESENT (not undefined /
// not null) but is NOT a finite number — a JSON string "7000", a boolean, an
// object, NaN. readNumber maps all of these to null (indistinguishable from
// absent), which is exactly how a stringified amount slipped past the amount
// gates. This helper flags the present-but-non-numeric case so the caller
// can treat it as the DANGEROUS input (violate / escalate), never as absent.
// A genuinely absent value (undefined / null) returns false — there is
// nothing to evaluate.
function presentButUnparseable(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== 'number' || !Number.isFinite(value);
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
