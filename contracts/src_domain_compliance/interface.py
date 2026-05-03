# === Domain Compliance Types (src_domain_compliance) v1 ===
# Pure type definitions for the pluggable, composable compliance framework. Defines component states, modification layers, detection questions, operator actions, and component specifications for per-tenant regulatory requirements (TCPA, HIPAA, state licensing). No IO, no registry - types only.

# Module invariants:
#   - ComplianceComponentState values must match the CHECK constraint in migration 20260502230304
#   - ComplianceLayer defines exactly eight modification layers
#   - ComplianceDetectionQuestion.followUps creates a tree structure (recursive type)
#   - ComplianceComponentSpec.id must be snake_case and match tenant_compliance_components.component_id
#   - ComplianceComponentSpec.version must be valid semver
#   - Component dependencies (requires) must not create cycles
#   - Component conflicts must be bidirectional (if A conflicts with B, B conflicts with A)
#   - All readonly fields enforce immutability at the type level

class ComplianceComponentState(Enum):
    """State a tenant's component activation is in. Mirrors the column CHECK constraint in migration 20260502230304."""
    inactive = "inactive"
    pending_operator_action = "pending_operator_action"
    active = "active"
    suspended = "suspended"
    deprecated = "deprecated"

class ComplianceLayer(Enum):
    """The eight modification layers a component can touch. A component declares which layers it modifies; the framework consults the declaration at activation and at each enforcement point."""
    prompt = "prompt"
    capability = "capability"
    review_class = "review_class"
    logging = "logging"
    audit = "audit"
    retention = "retention"
    onboarding = "onboarding"
    vendor = "vendor"

class ComplianceDetectionQuestion:
    """Detection question the onboarder asks to decide whether a component applies. yes triggers activation (or pending_operator_action if further config is required); no leaves the component inactive."""
    id: string                               # required, Unique identifier for the detection question
    prompt: string                           # required, The question text presented to the operator
    followUps: list[ComplianceDetectionQuestion] = None # optional, Tree-structured: a 'yes' on the parent reveals the followUps

class ComplianceOperatorAction:
    """Operator-side action that gates activation (BAA signing, license proof, jurisdiction declaration). Tracked by the framework as 'pending_operator_action' until resolved."""
    id: string                               # required, Unique identifier for the operator action
    description: string                      # required, Human-readable description of the action required
    blocks: BlocksType                       # required, What this action blocks until resolved: 'activation' (component cannot become active) or 'specific_capabilities' (component is partially active; some rules are held until the action completes)
    resolveVia: ResolveViaType               # required, How this action is resolved

class BlocksType(Enum):
    """What an operator action blocks until resolved"""
    activation = "activation"
    specific_capabilities = "specific_capabilities"

class ResolveViaType(Enum):
    """Resolution mechanism for operator actions"""
    document_signature = "document_signature"
    external_lookup = "external_lookup"
    manual_verification = "manual_verification"
    self_attestation = "self_attestation"

class ComplianceComponentSpec:
    """Full specification for a compliance component, including metadata, layers, dependencies, and required actions"""
    id: string                               # required, Registry key. Snake_case; matches the component_id stored on tenant_compliance_components
    name: string                             # required, Operator-readable name (UI surface)
    description: string                      # required, One-line description for the catalog
    version: string                          # required, Semver. Bumped when the regulation or implementation changes materially. Operators may need to re-acknowledge after a major version bump
    layers: list[ComplianceLayer]            # required, Layers this component modifies. Used by the framework for documentation, UI surfacing, and routing of enforcement calls
    requires: list[string]                   # required, Component IDs that must also be active for this one to activate
    conflicts: list[string]                  # required, Component IDs that cannot coexist with this one
    bundles: list[string]                    # required, Component IDs typically activated together
    detectionQuestions: list[ComplianceDetectionQuestion] # required, Onboarder-facing detection questions
    operatorActions: list[ComplianceOperatorAction] # required, Operator-side actions required before the component fully activates (BAA, license proof, etc.)

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ComplianceComponentState', 'ComplianceLayer', 'ComplianceDetectionQuestion', 'ComplianceOperatorAction', 'BlocksType', 'ResolveViaType', 'ComplianceComponentSpec']
