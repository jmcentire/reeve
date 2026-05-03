# === HIPAA Compliance Component (src_compliance_hipaa) v1 ===
#  Dependencies: ../domain/compliance.js, ./registry.js
# HIPAA compliance enforcement for covered-entity tenants handling protected health information (PHI). Implements BAA-gated activation, PHI keyword detection to reject outbound messages containing clinical content, and declares hooks across all eight compliance layers (onboarding, capability, review-class, prompt, logging, audit, retention, vendor). Primary defense: detectPhiKeywords function screens message bodies against conservative clinical-term patterns to prevent PHI leakage via non-compliant channels.

# Module invariants:
#   - HIPAA_COMPONENT_ID constant equals 'hipaa'
#   - PHI_KEYWORD_PATTERNS contains exactly 5 readonly regex patterns covering: diagnostics/mental-health, medications, treatment language, health conditions, medical procedures
#   - All PHI patterns are case-insensitive (flag 'i') and use word-boundary anchors (\b) for whole-word matching
#   - HIPAA_SPEC.version is '0.1.0'
#   - HIPAA_SPEC declares 8 layers: prompt, capability, review_class, logging, audit, retention, onboarding, vendor
#   - HIPAA_SPEC bundles 'tcpa' and 'state_mental_health_licensing' components
#   - HIPAA_SPEC requires 2 operator actions: 'sign_baa' (blocks activation) and 'attest_phi_scope' (blocks specific_capabilities)
#   - False positives in PHI detection (blocking legitimate messages) are considered acceptable to prevent false negatives (PHI leakage)

class PhiDetectionResult:
    """Result of PHI keyword detection in a message body. Contains boolean flag and list of matched clinical terms."""
    hasPhi: boolean                          # required, True if one or more PHI keyword patterns matched in the input body
    matchedTerms: readonly string[]          # required, Deduplicated, lowercased, sorted array of matched clinical terms. Empty when hasPhi is false. Surfaced in rejection reasons so operators see what triggered the block.

class ComplianceComponentSpec:
    """Specification for a compliance component (imported type from domain layer)"""
    pass

def detectPhiKeywords(
    body: string,
) -> PhiDetectionResult:
    """
    Conservative PHI keyword detector that scans message bodies for clinical content. Runs case-insensitive whole-word pattern matching against diagnostic terms (depression, anxiety, PTSD), medications (prescription, Xanax, Prozac), treatment language (diagnosis, symptoms, therapy), health conditions (diabetes, HIV, cancer), and medical procedures (biopsy, MRI result, lab result). Returns matched terms to surface in rejection reasons. This is a structural backstop — the agent's role prompt is the primary defense against clinical content leakage.

    Postconditions:
      - Returns hasPhi=false and empty matchedTerms array when body is empty/falsy
      - Returns hasPhi=true when one or more patterns match
      - matchedTerms are deduplicated, lowercased, trimmed, and sorted alphabetically
      - matchedTerms array is empty when hasPhi=false

    Side effects: none
    Idempotent: yes
    """
    ...

def registerComplianceComponent(
    spec: ComplianceComponentSpec,
) -> void:
    """
    Registers the HIPAA_SPEC compliance component specification with the global compliance registry (imported function, invoked at module load time)

    Postconditions:
      - HIPAA compliance component is registered in the global compliance registry

    Side effects: Mutates global compliance registry state
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PhiDetectionResult', 'ComplianceComponentSpec', 'detectPhiKeywords', 'registerComplianceComponent']
