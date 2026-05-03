# === Action Classifier (src_hypervisor_classifier) v1 ===
#  Dependencies: ../domain/types, ./review-classes
# Action classifier that determines the review class for operator actions by applying payload-driven and proposer-role-driven escalation rules. Starts with a baseline review class and applies monotonically increasing (never downgrading) rules to escalate from routine → standard → sensitive → restricted based on action type, payload data (e.g., quote amounts, refund amounts), and proposer role (apprentice proposals escalate one level higher).

# Module invariants:
#   - QUOTE_SENSITIVE_THRESHOLD_CENTS = 500000 (equivalent to $5,000)
#   - Review class escalation is monotonic: rules can only increase strictness, never decrease
#   - Escalation order: routine (rank 0) < standard (rank 1) < sensitive (rank 2) < restricted (rank 3)
#   - Payload rules are evaluated in order: largeQuoteRule, then refundLargerThanZeroRule
#   - First matching payload rule wins (but all rules are checked for potential escalation)
#   - Proposer-role escalation is applied after all payload rules
#   - Apprentice role always escalates by exactly one level (capped at restricted)
#   - Non-apprentice roles (journeyman, owner) do not trigger role-based escalation
#   - Missing or undefined proposerRole skips role-based escalation

class ClassifyArgs:
    """Arguments for classifying an action, including action type, payload data, and optional proposer role"""
    actionType: string                       # required, The type of action being classified (e.g., 'send_quote', 'issue_refund')
    payload: Record<string, unknown>         # required, Read-only payload data containing action-specific fields like amountCents
    proposerRole: OperatorRole = None        # optional, Role of the operator who proposed this action; optional because agent-only flows have no human proposer

class ReviewClass(Enum):
    """Review strictness levels from least to most restrictive"""
    routine = "routine"
    standard = "standard"
    sensitive = "sensitive"
    restricted = "restricted"

class OperatorRole(Enum):
    """Role of an operator in the system"""
    apprentice = "apprentice"
    journeyman = "journeyman"
    owner = "owner"

def classifyAction(
    args: ClassifyArgs,
) -> ReviewClass:
    """
    Classifies an action and returns its review class by applying baseline classification, payload-driven escalation rules (order-dependent, first matching rule wins), and proposer-role escalation. Rules can only escalate (never downgrade), making the classifier monotonically safer.

    Preconditions:
      - args.actionType is a non-empty string
      - args.payload is a read-only record

    Postconditions:
      - Returns a ReviewClass that is >= baseline review class (monotonic escalation)
      - If proposerRole is 'apprentice', result is at least one level higher than without role escalation
      - Payload rules are evaluated before proposer-role escalation

    Side effects: none
    Idempotent: yes
    """
    ...

def applyProposerRoleEscalation(
    role: OperatorRole,
    baseline: ReviewClass,
) -> ReviewClass:
    """
    Escalates review class by one level if proposer is an apprentice. Journeyman and owner roles return baseline unchanged. Capped at 'restricted' (cannot escalate beyond restricted).

    Postconditions:
      - If role is 'apprentice': routine→standard, standard→sensitive, sensitive→restricted, restricted→restricted
      - If role is not 'apprentice': returns baseline unchanged
      - Result rank >= baseline rank (monotonic)

    Side effects: none
    Idempotent: yes
    """
    ...

def baselineReviewClass(
    actionType: string,
) -> ReviewClass:
    """
    Returns the default review class for a given action type by delegating to defaultReviewClassFor from review-classes module.

    Postconditions:
      - Returns the default ReviewClass for the given actionType

    Side effects: none
    Idempotent: yes
    """
    ...

def largeQuoteRule(
    args: ClassifyArgs,
) -> ReviewClass | null:
    """
    Escalates send_quote actions to 'sensitive' if payload.amountCents >= 500000 ($5,000). Returns null if action is not 'send_quote', amount is missing/non-numeric, or amount is below threshold.

    Postconditions:
      - Returns 'sensitive' if actionType === 'send_quote' AND payload.amountCents >= 500000
      - Returns null if actionType !== 'send_quote'
      - Returns null if amountCents is missing, non-numeric, or < 500000

    Side effects: none
    Idempotent: yes
    """
    ...

def refundLargerThanZeroRule(
    args: ClassifyArgs,
) -> ReviewClass | null:
    """
    Escalates issue_refund actions to 'sensitive' if payload.amountCents > 0. Returns null if action is not 'issue_refund', amount is missing/non-numeric, or amount is zero or negative.

    Postconditions:
      - Returns 'sensitive' if actionType === 'issue_refund' AND payload.amountCents > 0
      - Returns null if actionType !== 'issue_refund'
      - Returns null if amountCents is missing, non-numeric, or <= 0

    Side effects: none
    Idempotent: yes
    """
    ...

def readNumber(
    value: unknown,
) -> number | null:
    """
    Safely extracts a finite number from an unknown value. Returns null if value is not a number or is non-finite (NaN, Infinity, -Infinity).

    Postconditions:
      - Returns the numeric value if typeof value === 'number' AND Number.isFinite(value)
      - Returns null otherwise (non-number, NaN, Infinity, -Infinity)

    Side effects: none
    Idempotent: yes
    """
    ...

def rank(
    c: ReviewClass,
) -> number:
    """
    Converts a ReviewClass to a numeric rank for comparison (routine=0, standard=1, sensitive=2, restricted=3). Used to determine escalation ordering.

    Preconditions:
      - c is one of: 'routine', 'standard', 'sensitive', 'restricted'

    Postconditions:
      - Returns 0 for 'routine'
      - Returns 1 for 'standard'
      - Returns 2 for 'sensitive'
      - Returns 3 for 'restricted'

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ClassifyArgs', 'ReviewClass', 'OperatorRole', 'classifyAction', 'applyProposerRoleEscalation', 'baselineReviewClass', 'largeQuoteRule', 'refundLargerThanZeroRule', 'readNumber', 'rank']
