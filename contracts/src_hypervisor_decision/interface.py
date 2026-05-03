# === Hypervisor Decision Engine (src_hypervisor_decision) v1 ===
#  Dependencies: ../domain/types, ./confidence, ./policies, ./review-classes
# Pure decision function for action proposals in the autonomous hypervisor. Routes actions to ship/queue/reject based on phase, review class, confidence threshold, Signet capability preflight, and tenant policies. Phase 1 (drafting) queues all; Phase 2 (shadow) ships all; Phase 3 (autonomous) applies review-class and confidence rules. Restricted actions never auto-ship; failed Signet preflight always rejects.

# Module invariants:
#   - Signet preflight denial always short-circuits to reject, regardless of phase or class
#   - Restricted review class never ships in any phase
#   - Phase 1 always queues all actions
#   - Phase 2 always ships all non-restricted actions that pass Signet preflight
#   - Phase 3 sensitive class always queues
#   - Phase 3 routine class always ships (if Signet allowed)
#   - Phase 3 standard class ships only if confidence meets threshold
#   - Policy violations always cause reject decision
#   - decide function is pure (no I/O, no external state mutation)
#   - decideWithPolicies checks policies before calling decide

Phase = 1 | 2 | 3

Decision = ShipDecision | QueueDecision | RejectDecision

class ShipDecision:
    """Action approved to execute immediately"""
    kind: str                                # required, Always 'ship'
    reason: str                              # required, Explanation for shipping

class QueueDecision:
    """Action queued for human review"""
    kind: str                                # required, Always 'queue'
    reason: str                              # required, Explanation for queueing

class RejectDecision:
    """Action rejected (policy or capability denial)"""
    kind: str                                # required, Always 'reject'
    reason: str                              # required, Explanation for rejection

class SignetPreflight:
    """Result of Signet capability preflight check"""
    allowed: bool                            # required, Whether action has required capabilities
    reason: str = None                       # optional, Denial reason if not allowed

class DecisionInput:
    """Input to pure decide function"""
    actionType: str                          # required, Type identifier for the action
    reviewClass: ReviewClass                 # required, Classification: routine, standard, sensitive, or restricted
    confidence: float                        # required, Confidence score in range [0, 1]
    phase: Phase                             # required, Current deployment phase
    signetPreflight: SignetPreflight         # required, Capability preflight result

class DecideWithPoliciesInput:
    """Extended input for I/O-aware decision function including tenant context"""
    actionType: str                          # required, Type identifier for the action
    reviewClass: ReviewClass                 # required, Classification: routine, standard, sensitive, or restricted
    confidence: float                        # required, Confidence score in range [0, 1]
    phase: Phase                             # required, Current deployment phase
    signetPreflight: SignetPreflight         # required, Capability preflight result
    tenantId: TenantId                       # required, Tenant identifier for policy lookup
    payload: dict                            # required, Action payload for policy evaluation

class DecideWithPoliciesResult:
    """Result of I/O-aware decision including policy violations"""
    decision: Decision                       # required, Final routing decision
    policyViolations: list[PolicyViolation]  # required, List of tenant policies violated (empty if none)

def decide(
    input: DecisionInput,
) -> Decision:
    """
    Pure decision function. Routes action proposal to ship/queue/reject based on phase, review class, confidence, and Signet preflight. No I/O, no side effects.

    Preconditions:
      - input.confidence is in range [0, 1]
      - input.phase is 1, 2, or 3
      - input.reviewClass is one of: routine, standard, sensitive, restricted

    Postconditions:
      - Returns reject if signetPreflight.allowed is False
      - Returns queue if reviewClass is 'restricted' (regardless of phase)
      - Returns queue if phase is 1 (regardless of class or confidence)
      - Returns ship if phase is 2 (regardless of class or confidence)
      - In phase 3: returns queue if reviewClass is 'sensitive'
      - In phase 3: returns ship if reviewClass is 'routine'
      - In phase 3 with reviewClass 'standard': returns ship if confidence meets threshold, else queue
      - Always returns a Decision with kind and reason fields populated

    Side effects: none
    Idempotent: yes
    """
    ...

async def decideWithPolicies(
    input: DecideWithPoliciesInput,
) -> DecideWithPoliciesResult:
    """
    I/O-aware wrapper around decide. Fetches active tenant policies, rejects if any vote against the action, otherwise delegates to pure decide function.

    Preconditions:
      - input.confidence is in range [0, 1]
      - input.phase is 1, 2, or 3
      - input.reviewClass is one of: routine, standard, sensitive, restricted
      - input.tenantId is a valid TenantId

    Postconditions:
      - Returns reject decision if any policy violations found, with policyViolations list populated
      - If no policy violations, returns result of decide(input) with empty policyViolations list
      - policyViolations always contains zero or more PolicyViolation objects
      - Reject reason format is 'policy denied — {policyKey}: {reason}; ...' when policies violated

    Errors:
      - policy_check_failure (Exception): checkPolicies throws exception during policy evaluation
          source: checkPolicies

    Side effects: Calls checkPolicies to fetch and evaluate tenant policies for this action
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Phase', 'Decision', 'ShipDecision', 'QueueDecision', 'RejectDecision', 'SignetPreflight', 'DecisionInput', 'DecideWithPoliciesInput', 'DecideWithPoliciesResult', 'decide', 'decideWithPolicies']
