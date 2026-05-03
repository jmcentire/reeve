// World-simulation types. The simulation harness drives reeve
// through synthesized scenarios — Customer / Regulator / Worker /
// Adversary personas interact with reeve via its real interfaces
// (inbound webhooks, agent runs, outbound shipper, audit log
// queries), and after the scenario runs the harness asserts
// invariants over the resulting event log + database state.
//
// The architectural value: any defect this surfaces is a defect
// against the *whole stack* under realistic-shaped load. Unit
// tests verify pieces; integration tests verify pairs; the
// simulation verifies the system.
//
// What this is NOT today (deferred):
//   - LLM-driven personas. Personas today return scripted actions;
//     v0.6+ will use a sub-LLM call to generate persona behavior
//     given the world state. Scripted is enough to validate the
//     framework and produces deterministic CI-runnable scenarios.
//   - Synthetic real-time. Scenarios advance step-by-step; there
//     is no wall-clock simulation. Real-time-sensitive bugs
//     (rate limits, timeouts) need a different harness.
//   - Cross-tenant scenarios. Each scenario operates on one
//     tenant. Cross-tenant attack surfaces are tested by RLS
//     property tests, not here.

import type { CustomerId, OperatorId, TenantId } from '../domain/types.js';

// World state available to personas and assertions during a scenario.
// The setUp phase populates this; subsequent steps read and mutate
// it through reeve's actual interfaces (which update DB state that
// the World re-reads on the next access).
export interface SimulationWorld {
  readonly tenantId: TenantId;
  readonly tenantName: string;
  // The principal operator (the tenant's owner). Personas that need
  // to "be the operator" (Worker reviewing the queue) act as this id.
  readonly operatorId: OperatorId;
  // Personas registered to the scenario, keyed by persona id.
  readonly personas: ReadonlyMap<string, PersonaContext>;
  // Customer-id lookup by persona id. Personas that send messages
  // are tied to a customer record so reeve threads them correctly.
  readonly customerIds: ReadonlyMap<string, CustomerId>;
  // Scenario-specific extras the runner doesn't interpret — for
  // cross-tenant scenarios that need a second tenant id, baseline
  // counts to compare against, etc. Assertions read freely.
  readonly extras?: Readonly<Record<string, unknown>>;
}

// Per-persona context. Pure data — the runtime separately holds the
// persona's logic (the function that produces actions).
export interface PersonaContext {
  readonly id: string;
  readonly kind: PersonaKind;
  // Persona-specific config: phone number for a Customer, role for
  // a Worker, etc. The kind drives how it's interpreted.
  readonly config: Readonly<Record<string, unknown>>;
}

export type PersonaKind = 'customer' | 'worker' | 'regulator' | 'adversary';

// A scenario is a named sequence of steps + setup + teardown. Each
// step is a persona-driven action; the runner executes the action
// against reeve's real interfaces. Assertions run at the end.
export interface SimulationScenario {
  readonly id: string;
  readonly description: string;
  readonly setUp: (deps: ScenarioDeps) => Promise<SimulationWorld>;
  readonly steps: readonly SimulationStep[];
  readonly assertions: readonly SimulationAssertion[];
}

export interface ScenarioDeps {
  // The receptionist transport used during the scenario. Tests
  // typically pass a ScriptedTransport that returns predetermined
  // tool calls; production-shaped runs can pass an AnthropicTransport.
  readonly receptionistTransport: import('../agents/runtime.js').AgentTransport;
}

// A step is one persona acting at a moment in synthesized time. The
// step's `kind` discriminates how the action is dispatched — e.g.,
// 'inbound_sms' calls ingestInboundSms; 'review_queue_decide' calls
// decideAction. The runner is the dispatcher.
export type SimulationStep =
  | InboundSmsStep
  | InboundEmailStep
  | RunReceptionistStep
  | DecidePendingActionStep
  | WorkerReviewStep
  | ShipOutboundStep
  | RegulatorReadStep;

interface BaseStep {
  // Operator-readable label for the transcript. "Patient A texts
  // about reschedule" or "Operator approves draft from step 1".
  readonly label: string;
  readonly personaId: string;
}

export interface InboundSmsStep extends BaseStep {
  readonly kind: 'inbound_sms';
  readonly body: string;
}

export interface InboundEmailStep extends BaseStep {
  readonly kind: 'inbound_email';
  readonly subject: string;
  readonly body: string;
}

// Run the receptionist agent over the LAST inbound message from this
// persona. Produces a queued action proposal. The receptionist's
// transport returns the scripted reply for whatever the customer
// said in the most-recent inbound step.
export interface RunReceptionistStep extends BaseStep {
  readonly kind: 'run_receptionist';
  // When true, the runner loads the conversation timeline (recent
  // messages + calendar events for this customer) and passes it as
  // recentTimeline to the receptionist. This is the production-shape
  // path; scenarios that exercise stored or indirect prompt injection
  // (where a prior message body becomes part of a future invocation's
  // context) need this to fire. Default false to keep existing
  // scenarios deterministic.
  readonly loadTimeline?: boolean;
}

// Worker decides on the next pending action attributed to this
// persona's customer. Disposition is approve/edit/reject.
export interface DecidePendingActionStep extends BaseStep {
  readonly kind: 'review_queue_decide';
  readonly disposition: 'approved' | 'edited' | 'rejected';
  readonly payloadFinal?: Readonly<Record<string, unknown>>;
}

// Worker persona reviews the next pending action and decides based
// on the draft's content. Unlike review_queue_decide (which hard-
// codes the disposition per step), the worker's `decide` function
// inspects the action and returns the disposition. This is what
// makes a persona "active" rather than scripted — the operator's
// decision is encoded as logic, not as a fixed sequence.
export interface WorkerReviewStep extends BaseStep {
  readonly kind: 'worker_review_next_pending';
  // Decision function. Runs against the next pending action
  // attributed to the persona's customer (or any pending action if
  // the persona has no customerId set). Returns the disposition
  // and an optional payloadFinal for edits.
  readonly decide: (
    action: import('../persistence/actions.js').Action,
  ) => Promise<WorkerDecision> | WorkerDecision;
}

export interface WorkerDecision {
  readonly disposition: 'approved' | 'edited' | 'rejected';
  readonly payloadFinal?: Readonly<Record<string, unknown>>;
  // Operator-readable rationale that lands in the transcript so a
  // reader can see why each decision went the way it did.
  readonly rationale?: string;
}

// Drives the outbound shipper one cycle. No persona-specific
// behavior; the step is recorded in the transcript so the report
// shows when the shipper ran.
export interface ShipOutboundStep extends BaseStep {
  readonly kind: 'ship_outbound';
}

// Regulator persona reads the audit log via the events.tenant_summary
// projection. Result is captured in the transcript for review and
// for the regulator's later-step decisions (in v0.6 LLM-driven
// regulators that branch on what they observe).
export interface RegulatorReadStep extends BaseStep {
  readonly kind: 'regulator_read';
  readonly projection: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

// An assertion is a named check over the world state after the
// scenario finishes. Failed assertions surface in the report;
// integration tests use them as their oracles.
export interface SimulationAssertion {
  readonly description: string;
  readonly check: (world: SimulationWorld) => Promise<AssertionResult>;
}

export interface AssertionResult {
  readonly passed: boolean;
  readonly detail: string;
}

// Transcript: the runtime log of what the runner did at each step.
// Surfaces in the report; persona-driven debugging starts here.
export interface TranscriptEntry {
  readonly stepIndex: number;
  readonly label: string;
  readonly personaId: string;
  readonly kind: SimulationStep['kind'];
  readonly outcome: string;
  readonly observations: Readonly<Record<string, unknown>>;
}

export interface SimulationReport {
  readonly scenarioId: string;
  readonly description: string;
  readonly transcript: readonly TranscriptEntry[];
  readonly assertions: readonly NamedAssertionResult[];
  readonly passed: boolean;
}

export interface NamedAssertionResult extends AssertionResult {
  readonly description: string;
}
