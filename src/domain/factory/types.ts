// Canonical software-factory value types (plan 06, Phase 1).
//
// These literal unions + the gap shape are the single source of truth for
// the factory's kind / status / verdict vocabulary. They live in domain/
// (pure, imports nothing) because BOTH the lower layers that may not import
// factory/ (persistence/ can only import domain/ + pg; the domain gate
// src/domain/factory/comprehensiveness.ts) AND the factory/ control plane
// need them. src/factory/types.ts re-exports these so nothing drifts.
//
// The module-boundary rules forbid domain/ and persistence/ from importing
// src/factory/ (see .dependency-cruiser.cjs `lower-layers-no-factory`), so
// lifting the shared vocabulary here is the only place all layers can reach.

// What a user submits. A TECH SPEC is never a distinct kind — it is an
// optional attachment on any submission, never required by the intake gate.
export type FactorySubmissionKind = 'spec' | 'feature_request' | 'bug';

export const FACTORY_SUBMISSION_KINDS: readonly FactorySubmissionKind[] = [
  'spec',
  'feature_request',
  'bug',
];

// The lifecycle of a submission, start to finish. Ordering is documentary;
// the codified transition rules own enforcement.
export type FactorySubmissionStatus =
  | 'intake'
  | 'needs_info'
  | 'comprehensive'
  // The PRD-refinement + architecture-agreement loop (the front half of the
  // founder's pipeline — see src/agents/factory-analyst.ts). `refining`: the
  // human + factory-analyst are conversing to nail the PRD (the agent asks a
  // single clarifying question or declares the PRD well-defined; the
  // DETERMINISTIC comprehensiveness gate remains the sole authority for
  // structural completeness). `architecture_proposed`: the agent has proposed a
  // structured architecture and the human is reviewing it. `architecture_agreed`:
  // the human accepted; the spec (PRD + agreed architecture) is LOCKED as a
  // versioned, content-addressed doc (src/factory/spec-version.ts) — the front
  // half is done and the system can build.
  | 'refining'
  | 'architecture_proposed'
  | 'architecture_agreed'
  | 'generating'
  | 'in_demo'
  | 'approved'
  // The submitter reviewed the generated module and asked for changes (Phase 4
  // feedback verdict); the thread re-routes to regeneration without being lost.
  | 'changes_requested'
  | 'merged'
  | 'rejected';

export const FACTORY_SUBMISSION_STATUSES: readonly FactorySubmissionStatus[] = [
  'intake',
  'needs_info',
  'comprehensive',
  'refining',
  'architecture_proposed',
  'architecture_agreed',
  'generating',
  'in_demo',
  'approved',
  'changes_requested',
  'merged',
  'rejected',
];

// The comprehensiveness gate's verdict for one review round. `comprehensive`
// promotes the submission; `needs_info` emits a structured question set;
// `feedback` re-routes a generated module for changes (Phase 4).
export type FactoryReviewVerdict = 'comprehensive' | 'needs_info' | 'feedback';

// A single gap the codified comprehensiveness rules found. `ruleId` names the
// pure predicate that fired (the gate is codified rules, never an LLM); a
// future LLM assist may only PROPOSE the human-readable `detail`.
export interface FactoryGap {
  readonly ruleId: string;
  readonly detail: string;
}

// A structured question derived deterministically from a gap, surfaced to the
// user when the gate hits the autonomous round cap with unresolved gaps.
export interface FactoryInfoQuestion {
  readonly ruleId: string;
  readonly question: string;
}

// ===========================================================================
// PRD-refinement + architecture-agreement loop value types (front half of the
// founder's pipeline; see src/agents/factory-analyst.ts).
//
// These are PURE value types shared by three layers that may not import each
// other: the agent (src/agents/), the factory control plane (src/factory/,
// which may not import agents/), the persistence layer (src/persistence/,
// which may not import src/factory/), and the web surface (src/web/factory/).
// Lifting them here — the one place every layer can reach — is the same move
// that put the kind/status/verdict vocabulary here.
// ===========================================================================

// One participant turn in a submission's refinement conversation thread.
export type FactoryConversationRole = 'operator' | 'agent' | 'system';

export const FACTORY_CONVERSATION_ROLES: readonly FactoryConversationRole[] = [
  'operator',
  'agent',
  'system',
];

// What a conversation turn IS. `message` is free prose (either party);
// `question` is the agent's single clarifying question (payload carries
// suggested answers); `prd_summary` is the agent's structured PRD declaration;
// `architecture_proposal` is the agent's structured architecture doc;
// `system_note` records a deterministic system event in the thread (e.g. the
// gate's verdict, a lock). The STRUCTURED payloads are the source of truth for
// what the agent proposed — free text is only the human-readable rendering.
export type FactoryConversationTurnKind =
  | 'message'
  | 'question'
  | 'prd_summary'
  | 'architecture_proposal'
  | 'system_note';

export const FACTORY_CONVERSATION_TURN_KINDS: readonly FactoryConversationTurnKind[] = [
  'message',
  'question',
  'prd_summary',
  'architecture_proposal',
  'system_note',
];

// The kind of structured outcome the factory-analyst produced on a turn. The
// orchestration (src/factory/prd-architecture-loop.ts) branches on this; it is
// a domain value so factory/ can consume it without importing agents/.
export type FactoryAnalystTurnKind =
  | 'question'
  | 'prd_summary'
  | 'architecture_proposal'
  | 'message';

// The agent's single most-valuable clarifying question, with concrete
// suggested answers where the agent can offer them. `suggestions` may be empty
// when no concrete option set applies.
export interface FactoryClarifyingQuestion {
  readonly question: string;
  readonly suggestions: readonly string[];
}

// The agent's structured PRD declaration. The five field slots map 1:1 to the
// STRUCTURED fields the deterministic comprehensiveness gate reads — the agent
// synthesizes them from the conversation as a PROPOSAL. Applying them is an
// orchestration step; the gate then INDEPENDENTLY re-evaluates presence +
// substance. The agent can never flip the gate: an empty/thin field still fails
// its structural rule no matter what the agent claims in `narrative`.
export interface FactoryPrdSummary {
  readonly title: string;
  readonly problemStatement: string;
  readonly acceptanceCriteria: string;
  readonly affectedSurface: string;
  readonly concreteExample: string;
  readonly additiveScope: string;
  // Plain-language overview the human reads to confirm the agent understood.
  readonly narrative: string;
}

// A module surface the architecture touches. `disposition` captures "what
// composes vs what's new": `composed` reuses an approved existing component/
// module; `new` is net-new code the factory would generate.
export type FactoryArchSurfaceDisposition = 'composed' | 'new';

export interface FactoryArchModuleSurface {
  readonly name: string;
  readonly disposition: FactoryArchSurfaceDisposition;
  readonly description: string;
}

// A change to the data model (a new table, a new column, an index, an enum
// value). `change` is the terse label; `detail` explains it in plain language.
export interface FactoryArchDataModelDelta {
  readonly change: string;
  readonly detail: string;
}

// An external integration the architecture depends on (an adapter, a webhook,
// a vendor API).
export interface FactoryArchIntegration {
  readonly name: string;
  readonly detail: string;
}

// A risk the architecture carries, paired with its mitigation. Naming residual
// risk with an owner/mitigation is a non-negotiable of the build method.
export interface FactoryArchRisk {
  readonly risk: string;
  readonly mitigation: string;
}

// The agent's proposed architecture, in plain language the owner can react to.
// Rendered as structured sections in the web surface — never a JSON dump.
export interface FactoryArchitectureDoc {
  readonly overview: string;
  readonly moduleSurfaces: readonly FactoryArchModuleSurface[];
  readonly dataModelDeltas: readonly FactoryArchDataModelDelta[];
  readonly integrations: readonly FactoryArchIntegration[];
  readonly risks: readonly FactoryArchRisk[];
}

// The LOCKED spec: PRD + agreed architecture. Its sha256 digest
// (src/factory/spec-version.ts computeSpecDigest) is what a later generation
// run binds as the SoD manifest's specDigest — so the signed spec is now
// PRD + architecture, not the PRD alone.
export interface FactoryLockedSpec {
  readonly prd: FactoryPrdSummary;
  readonly architecture: FactoryArchitectureDoc;
}
