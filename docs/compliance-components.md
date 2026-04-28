# Compliance Components

A pluggable, composable framework for handling per-tenant regulatory and compliance requirements. Each component is a self-contained unit that modifies reeve's behavior across well-defined layers when active for a tenant. Components compose; they declare dependencies and conflicts; they are added incrementally as design-partner needs justify them. Cross-references: [architecture.md](architecture.md), [onboarding-flow.md](onboarding-flow.md), [risk-register.md](risk-register.md), [role-and-scenarios.md](role-and-scenarios.md).

## Why This Architecture

Reeve's "vertical-agnostic" claim survives most operator scenarios but breaks at edges where compliance regimes impose structural requirements (HIPAA's audit-on-read, TCPA's consent tracking, GDPR's right-to-erasure overrides). The honest framing is: vertical-agnosticism applies to *workflow* — every operator is "customer reaches out → book → perform → invoice → pay → follow up" — and *compliance* is an orthogonal dimension that composes with workflow, not a vertical-specific tax.

Treating compliance as components has four payoffs:

- **Additive expansion**: a new component lands without disrupting existing tenants.
- **Honest scope statement**: at signup, reeve can tell an operator "we don't yet support X — we'll contact you when we do" and put them on a waitlist. The waitlist signals are the highest-quality roadmap input the company gets.
- **Maintainability**: when a regulation changes (CCPA amendments, a new state privacy law), one component is updated rather than ten code paths.
- **Operator-side action handling**: components that require something from the operator (BAA signing, license proof, jurisdiction declaration) have an explicit "blocked-on-operator" state, distinct from "active" or "inactive."

## The Eight Layers a Component Can Touch

A compliance component declares which of these layers it modifies. Most components touch 3-5 layers; HIPAA touches all eight; lighter-weight components might touch only one or two.

### 1. Prompt Layer

Snippets injected into agent role prompts when the component is active. Example: HIPAA injects "this tenant handles PHI; never discuss specific medical conditions, diagnoses, treatment details, or medications via text — redirect such questions to the next session" into the Receptionist and Operator-facing role prompts.

### 2. Capability Layer

Signet preflight rules added or modified. Example: HIPAA adds a rule that any outbound message containing diagnostic-keyword matches requires operator review regardless of phase. TCPA adds a rule that outbound SMS to a phone number not in a "consented" list is rejected before reaching the database.

### 3. Review-Class Layer

Actions that would normally be classified at one review class get reclassified higher when the component is active. Example: under FDCPA, any collections action against a debt over 30 days old is reclassified from `standard` to `sensitive`, requiring operator review. Without the component, the action would ship in Phase 3.

### 4. Logging Layer

Redaction rules, masking, and log-level requirements. Example: HIPAA's logging layer redacts message bodies from stdout logs entirely; pino's serializers strip the `body` field from any log entry tagged with the tenant. PCI-DSS would mask anything that looks like a card number with extreme prejudice.

### 5. Audit Layer

Additional events recorded that wouldn't be otherwise. Example: HIPAA requires audit on *reads* of customer records, not just writes. The component adds a database trigger that emits an event on every SELECT against the customers, conversations, or messages tables for that tenant. Without HIPAA active, only mutations produce events.

### 6. Retention Layer

Data retention periods adjusted; deletion-request handling modified. Example: HIPAA extends event retention from the 12-month default to 6 years. GDPR's right-to-erasure overrides the default retention behavior — a deletion request must be honored within 30 days regardless of normal retention policy. PCI-DSS forbids retaining card data longer than necessary.

### 7. Onboarding Layer

Additional questions, additional vendor setup, additional document signing during signup. Example: HIPAA adds a BAA review-and-sign step. GDPR adds an EU-establishment-and-DPO declaration. State contractor licensing adds a license-number-and-jurisdiction question and an automated lookup against the state license database.

### 8. Vendor Layer

Sometimes a component requires a different vendor implementation for a channel. Example: HIPAA mode for SMS may route through a HIPAA-compliant Twilio configuration (with BAA in place between reeve and Twilio) rather than the default Plivo path. EU-resident operators may need EU-region email infrastructure to satisfy data-residency requirements.

## Component Interface

```typescript
// src/compliance/interface.ts

export interface ComplianceComponent {
  // Identity
  id: string;                          // e.g., "hipaa", "tcpa", "ccpa"
  name: string;                        // operator-facing name
  description: string;                 // brief operator-facing description
  version: string;                     // semver; bumps when regulation changes
  
  // Detection at onboarding
  detectionQuestions: DetectionQuestion[];
  
  // Dependency model
  requires: string[];                  // component IDs that must also be active
  conflicts: string[];                 // component IDs that cannot coexist
  bundles: string[];                   // component IDs that are typically activated together
  
  // Layer modifications
  promptModifications?: PromptModification[];
  capabilityRules?: SignetRule[];
  reviewClassModifications?: ReviewClassModification[];
  loggingRules?: LoggingRule[];
  auditRules?: AuditRule[];
  retentionPolicy?: RetentionPolicy;
  onboardingSteps?: OnboardingStep[];
  vendorOverrides?: VendorOverride[];
  
  // Operator-side actions that gate activation
  operatorActions?: OperatorAction[];
  
  // Validation: is this component currently functioning correctly for this tenant?
  validate(tenantId: string): Promise<ComponentHealth>;
}

export interface DetectionQuestion {
  id: string;
  prompt: string;                      // operator-facing question
  type: 'yes_no' | 'select' | 'jurisdiction';
  followUps?: DetectionQuestion[];     // tree-structured for nested questions
  triggersComponent: string | null;    // null = pure information; string = component ID to activate
}

export interface OperatorAction {
  id: string;                          // e.g., "sign_baa", "verify_license"
  description: string;
  blocks: 'activation' | 'specific_capabilities' | 'reporting';
  resolveVia: 'document_signature' | 'external_lookup' | 'manual_verification';
  expiresAfter?: Duration;             // some actions need re-confirmation periodically
}
```

The interface is a contract. A new component is a TypeScript module that implements it; the registry discovers and loads components at startup.

## Component Registry and Tenant Assignment

Each tenant has a `tenant_compliance_components` table row per active component, with state:

- `inactive` — not configured for this tenant
- `pending_operator_action` — operator answered yes during onboarding but hasn't completed required action (BAA signing, license proof)
- `active` — fully active; all modifications applied
- `suspended` — temporarily disabled by operator request or component health check failure
- `deprecated` — component is being phased out; tenant should migrate to a replacement

State transitions are events in the audit log. The hypervisor consults the registry on every action: which components are active for this tenant, what modifications do they impose?

When a component is added to the codebase (a new component is built), existing tenants are not automatically opted in. They are notified ("we now support X; if your business handles Y, you may want to enable this") but activation is operator-initiated.

## Dependency Model

Components have three relationship types:

- `requires` — hard dependency. HIPAA requires `audit-on-read` infrastructure (which itself is a base component, not user-facing). If a required component is inactive, this one cannot activate.
- `conflicts` — cannot coexist. Hypothetical example: a "no-PII-storage" component conflicts with "customer-history-tracking" (mutually exclusive operating models).
- `bundles` — typically activated together. HIPAA bundles with state mental-health licensing; activating one prompts the operator to review the other.

The registry resolves a tenant's active set as a directed acyclic graph; cycle detection runs at registry-load time, not at tenant-activation time, so a misconfigured component is caught in CI rather than in production.

## Operator-Side Action Handling

A component can require an operator-side action before fully activating. This produces a `pending_operator_action` state where the tenant is provisioned but the component's modifications are partially or fully held until the action completes.

Examples:

- **HIPAA**: requires BAA signed. Until then, the tenant is provisioned in HIPAA mode for *prompts and capability rules* (so no PHI is improperly handled in the interim) but the system makes no claim of HIPAA compliance, blocks any outbound that depends on the BAA being in place, and surfaces a daily reminder to the operator until signed.
- **State contractor licensing**: requires license number + jurisdiction. Reeve attempts an automated lookup against the state license database; if the lookup confirms, component activates; if it fails or no automated lookup exists, the operator uploads license proof for manual verification.
- **GDPR**: requires the operator to declare their EU establishment and (if applicable) appoint a Data Protection Officer. Until declared, certain capabilities (collecting EU-resident customer data via specific channels) are blocked.

The operator-side action is a structured object in the component definition; the framework handles tracking, reminders, and unblocking. Components do not implement their own ad-hoc reminder logic.

## Onboarding Integration

The onboarding flow ([onboarding-flow.md](onboarding-flow.md)) gains a structured "compliance walkthrough" step after the conversational intake. The agent walks the operator through the active component-detection questions in a friendly conversational style:

> **Reeve**: "A few quick questions about your business so I configure things correctly. Do you handle protected health information — medical records, treatment notes, or anything HIPAA covers?"
> **Operator**: "Yes, I'm a therapist."
> **Reeve**: "Got it. Do you accept any insurance billing, or is it all private-pay?"
> **Operator**: "Private-pay only."
> **Reeve**: "Easier — that takes a few specific components off the table. I'll set you up in HIPAA mode and we'll need a Business Associate Agreement signed before you can go live..."

Detection questions are tree-structured. A `yes` to a parent question reveals follow-ups; a `no` skips them. The result is a structured set of `(component_id, activation_decision)` pairs, plus a list of "unsupported" components the operator answered yes to.

For unsupported components, reeve issues an honest response:

> **Reeve**: "You mentioned you operate in the EU. We don't yet support GDPR-mode tenants — we want to handle EU privacy obligations correctly and we're not there yet. I've added you to the GDPR waitlist; we'll email you when we ship that component, usually 2-4 months out. In the meantime, we can't onboard your EU operations through reeve. Would you still like to proceed with your US operations only, or wait until we support EU?"

The waitlist is not a marketing list. It's a roadmap-priority signal. Components with the most waitlist entries get built sooner.

## Component Catalog and Disposition

The initial catalog, with disposition by version. "v0 baseline" means baked into reeve's defaults, not a discrete component. "Component" entries are real components in the registry.

| Item | Disposition | Rationale |
|---|---|---|
| ADA accessibility (operator's communications) | v0 baseline | Universal best-practice; operator UI and outbound messaging are accessibility-aware by default. Not a discrete regime to opt into. |
| Generic encryption-at-rest, audit on writes | v0 baseline | Universal; not a component. |
| 12-month default retention | v0 baseline | Universal default; components override. |
| **HIPAA** (PHI handling) | v0.5 component | First specialized component. Driven by therapist / massage / mental-health design partner shapes. Touches all eight layers. Requires BAA. |
| **TCPA** (outbound SMS marketing consent) | v0.5 component | Universal applicability the moment any tenant uses reeve for outbound campaigns. Touches capability + audit + onboarding layers. Requires consent-tracking sub-system. |
| **CAN-SPAM** (email marketing) | v0.5 component | Pairs with TCPA; same shape, different channel. Lighter-weight than TCPA. |
| **CCPA** (California privacy) | v1 component | Activates for tenants with California customers. Adds right-to-know, right-to-delete, right-to-opt-out. Touches retention + audit + onboarding layers. |
| **COPPA** (under-13 minors) | v1 component | For tutoring, kids' programs, pediatric-adjacent businesses. Adds parental-consent tracking, restricted data collection. |
| **FDCPA** (debt collection over 30 days) | v1 component | Reclassifies aggressive collections actions to sensitive. Adds dunning-language compliance. Affects Bob and other service businesses with overdue accounts. |
| **State contractor licensing** | Waitlist (state-by-state) | Plumbing, electrical, HVAC, roofing in licensed states. Component is parameterized by state; new states added as design partners need them. |
| **State cosmetology / massage / mental-health licensing** | Waitlist | Same shape as contractor licensing; different professions. |
| **GDPR** (EU operations) | Waitlist | Significant lift (data residency, lawful-basis tracking, DPO requirement). Built when an EU operator is committed to onboarding. |
| **PCI-DSS** | Waitlist | Only relevant if operator does anything with card data outside Stripe — rare for the target segment. Built on demand. |
| **DOT regulations** | Waitlist | For transportation businesses (delivery, freight). Out of scope until a transport operator is interested. |
| **HOA / co-op rules** | Waitlist | Some service operators are bound by client HOA rules. Rare; build on demand. |

For each waitlist entry, the registry tracks how many tenants are blocked on it. The top-3 waitlist counts become roadmap inputs every quarter.

## How a Component Is Built

A new component is a focused 1-3 sprint effort, not a quarter-long project, *if* the framework is well-designed. The development workflow:

1. **Specification phase** (1-3 days): write a component design doc covering: regulation summary, detection questions, layer modifications, operator-side actions, validation criteria, edge cases. Lawyer review for high-stakes components (HIPAA, GDPR, FDCPA).
2. **Implementation phase** (1-2 weeks): write the component module, registering it with each layer's modification API. Most layer APIs are declarative (provide a SignetRule, provide a LoggingRule, provide a RetentionPolicy); some require code (BAA signing flow, custom audit triggers).
3. **Test phase** (3-5 days): unit tests for each modification; integration tests with a synthetic tenant in component-active state; adversarial tests (does the component prevent the bad outcomes it's supposed to?). All tests run against the existing test suite; no test changes outside `tests/compliance/<component>/`.
4. **Documentation phase** (2-3 days): operator-facing component description (one page), internal design doc, addition to the catalog above with disposition and version.
5. **Rollout phase** (1-3 days): ship the component to staging, validate against existing tenants (component should be no-op for tenants that don't have it active), run a security and privacy review.

A component that has been on the waitlist long enough to warrant building should land in 3-4 weeks of focused work. Components that are simpler (CAN-SPAM is much lighter than HIPAA) land in 1-2 weeks.

## Maintenance and Regulatory Drift

Regulations change. Components must too:

- **Each component has a `version` field**. When a regulation changes meaningfully, the component's version bumps and a migration runs against every tenant with the component active.
- **Sunset windows**: when a component is updated, tenants have a grace period to operate under the old version (typically 90 days) before forced upgrade. This is announced in the morning summary so operators are not surprised.
- **Annual review**: every component is re-examined annually against the current regulation text. Lawyer review for high-stakes components. Out-of-date components are flagged in operations dashboards.
- **Regulatory-watch process**: subscribe to the relevant regulatory feeds (HIPAA OCR newsletter, FTC enforcement actions, EU Commission updates, state AG bulletins) and triage updates against the component catalog. This is an operations responsibility, not engineering, but the regulatory-watch findings translate into engineering tickets.

The framework's value compounds: once the component infrastructure exists, adding the 11th component is much cheaper than adding the 1st. Maintenance becomes tractable because each component is bounded.

## How This Integrates with Existing Architecture

| Existing concept | Compliance component effect |
|---|---|
| Hypervisor review classes | Components add or escalate review classes per tenant. The hypervisor reads the active component set on every action. |
| Signet preflight rules | Components add capability rules. Signet's rule-evaluation order respects component priority (highest-priority component wins on conflict). |
| Agent role prompts | Components inject snippets into the role prompt template at render time. The prompt is composed: base role prompt + tenant config + active component snippets. |
| Append-only event log | Components add audit events (HIPAA's audit-on-read) and modify retention. The event log structure is unchanged; component metadata tags the events. |
| Onboarding flow | Components add detection questions and operator actions to the conversational onboarding. The onboarding agent's prompt includes the active component set. |
| Channel adapters | Components can declare vendor overrides per channel. The adapter resolution at call time consults active components. |
| Per-tenant Signet vault | Components can require additional credentials (HIPAA-compliant SMS provider key separate from default Plivo key). |

No existing architectural concept is invalidated. Components are an additive layer that lives between the tenant configuration and the existing systems.

## v0.5 Implementation Plan for the First Components

The first two components ship in v0.5, alongside the apprentice integration. They are chosen to validate the framework, not to maximize coverage:

- **HIPAA**: high-touch, all-eight-layer component. If HIPAA can be built cleanly within the framework, the framework is sound. Driven by a real Lisa-shaped design partner.
- **TCPA**: medium-touch, capability + audit + onboarding layers. Validates the framework on a different shape — a component that applies broadly across many tenants (anyone using outbound SMS marketing) rather than a vertical-specific one.

The two together exercise all eight layers, two distinct dependency patterns (HIPAA bundles with state mental-health licensing; TCPA stands alone), and the operator-side-action machinery (BAA for HIPAA; consent-tracking-sub-system for TCPA).

The v0.5 sprint that ships them is bounded: 4-6 weeks of focused work for both, after the framework infrastructure (which is part of the v0.5 build).

## Open Questions

- **Component priority on conflict.** Two components both apply rules to the same channel; which wins? Default: alphabetical (deterministic, easy to reason about). Alternative: explicit priority field. To decide: pick when first conflict arises in real component code.
- **Per-tenant component overrides.** Can a tenant operator override a component's setting (e.g., extend retention beyond the component default)? Default: no, components are authoritative. Alternative: allow within bounds. To decide: when a real operator requests it.
- **Component bundling for industry verticals.** Should there be "starter packs" — "HVAC plumber" pack activates a specific set of components? Useful for marketing, risky for compliance accuracy. Lean: no, individual activation only; recommend bundles in onboarding but require explicit consent for each.
- **Lawyer review process.** Most components need legal review before shipping. Solo founder cannot retain ongoing legal counsel for v0/v0.5; design partner agreements that include their own counsel review (Lisa's BAA review, e.g.) cover initial components. Engage outside counsel formally at v1.
- **Component testing in production**. A new component might silently break for existing tenants if it accidentally applies. Mitigation: components have a staged rollout — `dry-run` for 7 days (logs what *would* happen), then `enforce` (actually does). The Signet shadow-mode pattern transferred to compliance components.
- **Component-level metrics**. How is operator-perceived value tracked per component? "How much extra friction does HIPAA mode add?" "Are TCPA-mode tenants violating the rules anyway?" Defer until v1, but plan for it.
