// Compliance component types. The pluggable, composable framework for
// per-tenant regulatory requirements designed in
// docs/compliance-components.md. Each component declares which of the
// eight layers it touches (prompt, capability, review-class, logging,
// audit, retention, onboarding, vendor) and the framework activates
// those modifications when the tenant opts in.
//
// This module is pure types — no IO, no registry. The registry lives
// in src/compliance/registry.ts; concrete components (TCPA, HIPAA,
// state licensing) live alongside it. Domain stays free of vendor and
// job dependencies per CLAUDE.md.

// State a tenant's component activation is in. Mirrors the column
// CHECK constraint in migration 20260502230304.
export type ComplianceComponentState =
  | 'inactive' // not configured for this tenant
  | 'pending_operator_action' // operator opted in but operator-side action incomplete
  | 'active' // fully active; all modifications applied
  | 'suspended' // temporarily disabled by operator request or health-check failure
  | 'deprecated'; // component is being phased out

// The eight modification layers a component can touch. A component
// declares which layers it modifies; the framework consults the
// declaration at activation and at each enforcement point.
export type ComplianceLayer =
  | 'prompt' // role-prompt snippets injected
  | 'capability' // Signet preflight rules
  | 'review_class' // action review-class escalation
  | 'logging' // redaction / masking rules
  | 'audit' // additional events recorded (e.g. read events)
  | 'retention' // data retention period overrides
  | 'onboarding' // additional questions and operator-side actions
  | 'vendor'; // alternate vendor implementations

// Detection question the onboarder asks to decide whether a component
// applies. yes triggers activation (or pending_operator_action if
// further config is required); no leaves the component inactive.
export interface ComplianceDetectionQuestion {
  readonly id: string;
  readonly prompt: string;
  // Tree-structured: a 'yes' on the parent reveals the followUps.
  readonly followUps?: readonly ComplianceDetectionQuestion[];
}

// Operator-side action that gates activation (BAA signing, license
// proof, jurisdiction declaration). Tracked by the framework as
// 'pending_operator_action' until resolved.
export interface ComplianceOperatorAction {
  readonly id: string;
  readonly description: string;
  // What this action blocks until resolved:
  //   - 'activation'           — component cannot become active
  //   - 'specific_capabilities'— component is partially active; some rules
  //                              are held until the action completes
  readonly blocks: 'activation' | 'specific_capabilities';
  readonly resolveVia:
    | 'document_signature'
    | 'external_lookup'
    | 'manual_verification'
    | 'self_attestation';
}

export interface ComplianceComponentSpec {
  // Registry key. Snake_case; matches the component_id stored on
  // tenant_compliance_components.
  readonly id: string;
  // Operator-readable name (UI surface).
  readonly name: string;
  // One-line description for the catalog.
  readonly description: string;
  // Semver. Bumped when the regulation or implementation changes
  // materially. Operators may need to re-acknowledge after a major
  // version bump.
  readonly version: string;
  // Layers this component modifies. Used by the framework for
  // documentation, UI surfacing, and routing of enforcement calls.
  readonly layers: readonly ComplianceLayer[];
  // Component IDs that must also be active for this one to activate.
  readonly requires: readonly string[];
  // Component IDs that cannot coexist with this one.
  readonly conflicts: readonly string[];
  // Component IDs typically activated together.
  readonly bundles: readonly string[];
  // Onboarder-facing detection questions.
  readonly detectionQuestions: readonly ComplianceDetectionQuestion[];
  // Operator-side actions required before the component fully
  // activates (BAA, license proof, etc.).
  readonly operatorActions: readonly ComplianceOperatorAction[];
}
