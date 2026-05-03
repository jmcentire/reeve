# === Hypervisor Policy Check Engine (src_hypervisor_policies) v1 ===
#  Dependencies: ../domain/types, ../persistence/tenant-policies
# Policy-check engine that validates agent actions against tenant-configured policies. Acts as a brake-only mechanism - policies can only reject actions, never accelerate them. Supports three built-in rules: no_sundays (rejects Sunday appointments), pricing_min_amount (enforces quote floors), and refund_max_amount (caps refund amounts). Uses a pluggable registry pattern for extensibility.

# Module invariants:
#   - policyRules is a global Map<string, PolicyRule> registry
#   - Module registers three built-in rules at load time: 'no_sundays', 'pricing_min_amount', 'refund_max_amount'
#   - Unknown policy keys are silently ignored (forward compatibility guarantee)
#   - Policies can only reject actions, never approve (brake-only mechanism)
#   - All rule functions return PolicyViolation | null (null means allow)
#   - Amount comparisons use cents as integer unit
#   - Date calculations use UTC timezone in absence of tenant-specific timezone

class PolicyViolation:
    """A policy violation returned when a rule rejects an action"""
    policyKey: string                        # required, The policy key that triggered the violation
    reason: string                           # required, Human-readable reason for the rejection

class PolicyCheckInput:
    """Input to the policy check engine describing the proposed action"""
    tenantId: TenantId                       # required, Tenant identifier for policy lookup
    actionType: string                       # required, Type of action being proposed (e.g., 'book_appointment', 'send_quote', 'issue_refund')
    payload: Record<string, unknown>         # required, Action-specific payload containing parameters to validate

class PolicyRule:
    """Type alias for policy rule functions"""
    policy: TenantPolicy                     # required, Policy configuration from database
    input: PolicyCheckInput                  # required, Action being checked

TenantId = primitive  # Tenant identifier type imported from domain layer

class TenantPolicy:
    """Tenant policy record from persistence layer with key and value fields"""
    pass

async def checkPolicies(
    input: PolicyCheckInput,
) -> Promise<readonly PolicyViolation[]>:
    """
    Evaluates all active tenant policies against a proposed action. Returns list of violations; empty array means no policies blocked the action. Async function that queries database for tenant policies then applies registered rules.

    Preconditions:
      - input.tenantId must be valid
      - input.actionType must be a string
      - input.payload must be a Record object

    Postconditions:
      - Returns array of PolicyViolation objects for each policy that rejected the action
      - Returns empty array if no policies voted reject
      - Unknown policy keys are silently ignored (forward compatibility)

    Side effects: Calls listTenantPolicies(tenantId) to fetch policies from database
    Idempotent: no
    """
    ...

def registerPolicyRule(
    key: string,
    rule: PolicyRule,
) -> void:
    """
    Registers a policy rule function in the global policyRules map. Used at module load time to register built-in rules and provides extension point for future plugin-contributed rules.

    Preconditions:
      - key must be a non-empty string
      - rule must be a function matching PolicyRule signature

    Postconditions:
      - policyRules map contains key-rule mapping
      - Subsequent applyRule calls for this key will invoke this rule

    Side effects: Mutates global policyRules map
    Idempotent: no
    """
    ...

def __test_clearPolicyRules() -> void:
    """
    Clears the global policyRules registry. Exported specifically for tests that need to reset registry state between test runs.

    Postconditions:
      - policyRules map is empty
      - All registered rules are removed

    Side effects: Mutates global policyRules map
    Idempotent: no
    """
    ...

def applyRule(
    policy: TenantPolicy,
    input: PolicyCheckInput,
) -> PolicyViolation | null:
    """
    Dispatches policy evaluation to the registered rule function for the policy's key. Returns null if no rule is registered (forward-compatible silent ignore).

    Preconditions:
      - policy must have a key property

    Postconditions:
      - Returns PolicyViolation if rule rejects the action
      - Returns null if rule allows the action or key is unknown

    Side effects: none
    Idempotent: no
    """
    ...

def noSundaysRule(
    policy: TenantPolicy,
    input: PolicyCheckInput,
) -> PolicyViolation | null:
    """
    Enforces no_sundays policy: rejects book_appointment actions that start on Sunday (UTC day-of-week 0). Only active when policy.value.enabled is true. Returns null if policy disabled, wrong action type, or not Sunday.

    Preconditions:
      - policy.value.enabled must be boolean
      - input.payload.startsAt should be ISO date string if present

    Postconditions:
      - Returns PolicyViolation with policyKey='no_sundays' if booking is on Sunday
      - Returns null if policy disabled, action is not 'book_appointment', startsAt missing/invalid, or not Sunday
      - Uses UTC timezone for day-of-week calculation

    Side effects: none
    Idempotent: no
    """
    ...

def pricingMinAmountRule(
    policy: TenantPolicy,
    input: PolicyCheckInput,
) -> PolicyViolation | null:
    """
    Enforces pricing_min_amount policy: rejects send_quote actions with payload.amountCents below configured floor. Only active when enabled. Missing or non-numeric amounts skip the rule (under-block strategy).

    Preconditions:
      - policy.value.enabled must be boolean
      - policy.value.amountCents should be positive number if present
      - input.payload.amountCents should be number if present

    Postconditions:
      - Returns PolicyViolation with policyKey='pricing_min_amount' if amount < floor
      - Returns null if policy disabled, action is not 'send_quote', floor invalid/non-positive, or amount >= floor
      - Violation reason includes formatted amounts in decimal dollars

    Side effects: none
    Idempotent: no
    """
    ...

def refundMaxAmountRule(
    policy: TenantPolicy,
    input: PolicyCheckInput,
) -> PolicyViolation | null:
    """
    Enforces refund_max_amount policy: rejects issue_refund actions with payload.amountCents above configured cap. Single-shot per-issuance cap (not aggregated). Cap of 0 is meaningful (blocks all positive refunds).

    Preconditions:
      - policy.value.enabled must be boolean
      - policy.value.amountCents should be non-negative number if present
      - input.payload.amountCents should be number if present

    Postconditions:
      - Returns PolicyViolation with policyKey='refund_max_amount' if amount > cap
      - Returns null if policy disabled, action is not 'issue_refund', cap invalid/negative, or amount <= cap
      - Cap of 0 blocks all positive refunds
      - Violation reason includes formatted amounts in decimal dollars

    Side effects: none
    Idempotent: no
    """
    ...

def readBoolean(
    value: unknown,
) -> boolean:
    """
    Safe boolean extractor. Returns true only if value is exactly true (strict equality), false otherwise.

    Postconditions:
      - Returns true if and only if value === true
      - Returns false for all other values (including truthy values)

    Side effects: none
    Idempotent: no
    """
    ...

def readDate(
    value: unknown,
) -> Date | null:
    """
    Safe date parser. Attempts to parse string as Date, returns null if value is not a string or parsing fails.

    Postconditions:
      - Returns Date object if value is string parseable as valid date
      - Returns null if value is not string or date is invalid (NaN timestamp)

    Side effects: none
    Idempotent: no
    """
    ...

def readNumber(
    value: unknown,
) -> number | null:
    """
    Safe number extractor. Returns number only if value is a finite number, null otherwise.

    Postconditions:
      - Returns number if value is number and Number.isFinite(value) is true
      - Returns null for non-numbers, NaN, Infinity, -Infinity

    Side effects: none
    Idempotent: no
    """
    ...

def formatCents(
    cents: number,
) -> string:
    """
    Formats cents as decimal dollars string for human-readable violation reasons. Two decimal places, no currency symbol (currency-agnostic).

    Preconditions:
      - cents must be a number

    Postconditions:
      - Returns string with two decimal places
      - Result is cents/100 formatted with toFixed(2)
      - No currency symbol or locale-specific formatting

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PolicyViolation', 'PolicyCheckInput', 'PolicyRule', 'TenantPolicy', 'checkPolicies', 'registerPolicyRule', '__test_clearPolicyRules', 'applyRule', 'noSundaysRule', 'pricingMinAmountRule', 'refundMaxAmountRule', 'readBoolean', 'readDate', 'readNumber', 'formatCents']
