# Apprentice Generalization Design

Concrete plan for how reeve consumes the existing apprentice framework. Resolves the Critical finding from [self-review.md](self-review.md) C-1. Cross-references: [architecture.md](architecture.md), [build-plan.md](build-plan.md), [tech-stack.md](tech-stack.md).

## Current State of Apprentice

Apprentice (`~/Code/apprentice`) is a published, working framework — not a sketch. Key facts that constrain reeve's integration plan:

- **Distributed as `pip install apprentice-ai`**. Has a stable Python API (`from apprentice import Apprentice`) and a CLI (`apprentice run / serve / status / report / ingest`).
- **Runs as an HTTP server**. `apprentice serve` exposes `/v1/run`, `/v1/status`, `/v1/skills`, `/v1/events`, `/v1/feedback`, `/v1/recommendations`, `/v1/report`, `/health`. This is the integration surface reeve will use.
- **28 components, ~2,628 tests, Python 3.12+**. Component decomposition (per its `design.md`): `config_and_registry`, `confidence_engine` (evaluators + phase_manager + rolling_window), `external_interfaces` (remote API + local model), `training_pipeline` (data store + fine-tuning + validator), `router`, `sampling_scheduler`, `unified_interface`, `reporting`.
- **Teacher in apprentice = frontier API** (Claude, GPT). Returns structured TaskResponse used as ground truth. The "remote_api_client" component handles this.
- **Student in apprentice = local fine-tuned SLM** via Ollama / vLLM / llama.cpp, with LoRA fine-tuning via Unsloth, OpenAI fine-tuning, or HuggingFace Trainer.
- **Phase model in apprentice has four phases**, not three: `shadow` (100% frontier, local runs in background) → `canary` (small % to local) → `primary` (majority to local, frontier as fallback) → `autonomous` (100% local). Phase transitions are correlation-driven; regression auto-reverts.
- **Output evaluators**: `structured_match`, `exact_match`, `semantic_similarity`. Plus a custom-evaluator hook (Python dotted path).

## The Semantic Mismatch with Reeve

The earlier framing "operator is the teacher, Claude is the apprentice" doesn't translate cleanly into apprentice's existing model. Three substantive differences:

### 1. The Teacher

Apprentice's teacher is an API endpoint that returns a structured response synchronously. Reeve's "teacher" is the operator, who emits **labels** asynchronously via approve / edit / reject events on agent-drafted output. The operator does not produce the output themselves; they grade output produced by Claude.

This means reeve's setup is not "use the operator as a drop-in replacement for the frontier API." The operator is more like a **labeling source** that grades a frontier model's output. Apprentice's existing structure expects the teacher to *produce* the ground truth; reeve has the teacher *grade* it.

### 2. The Student

In apprentice, the student is what eventually serves traffic — the goal is to replace expensive frontier calls with cheap local inference. The student is a fine-tuned SLM.

In reeve, "Claude is the apprentice" means Claude is what produces drafts that the operator grades. There is no goal of replacing Claude with something cheaper at inference time (at least not in v0.5). The "apprentice gets better" means Claude's drafts get better at predicting what the operator will approve — through prompt-engineering, few-shot from labeled examples, prompt-cache state, or eventually a fine-tuned alternative. The student is a *function from inputs to drafts*, not a fixed model.

### 3. The Phase Semantics

Apprentice phases describe **traffic routing**: how much traffic goes to local vs. frontier. Reeve phases describe **autonomy**: how much human review each agent action requires before it ships.

| Concept | Apprentice | Reeve |
|---|---|---|
| Phase 1 / shadow | 100% frontier; local runs in background to collect parity data | Every agent action queued for operator review; no autonomous shipping |
| Phase 2 / canary | Small % traffic to local, compared against frontier | Routine actions can ship if confidence high; correlation tracked |
| Phase 3 / primary, autonomous | Majority/all traffic to local | Agent ships without per-action review for routine + standard classes |

The transitions are correlation-driven in both, but the *thing being correlated* differs:
- Apprentice: local-model-output vs. frontier-model-output (same input, two models, did they agree?)
- Reeve: agent-drafted-output vs. operator-final-output (one model, then human edit; how close was the draft to what shipped?)

## The Integration Plan

Given the mismatch, reeve does NOT make apprentice's existing teacher/student model do something it wasn't designed for. Instead, reeve uses apprentice's **primitives** (the parts that are domain-neutral) and implements its own controller.

Three integration options were considered:

- **Option A**: refactor apprentice to natively support an "operator-as-teacher, Claude-as-apprentice" mode. Heavy upstream work. Apprentice gains complexity not relevant to its existing users.
- **Option B**: reeve composes apprentice's library primitives (rolling window, evaluators, phase manager state machine) into a reeve-specific controller with reeve's phase semantics. Apprentice unchanged. Selected.
- **Option C**: extract apprentice's phase machinery into a third shared package (`phase-controller` or similar), depended on by both apprentice and reeve. Cleanest long-term but most upstream work.

**Selected: Option B for v0.5. Revisit Option C in v1 if a third consumer emerges.**

This means:

1. Reeve does NOT call `apprentice.run()` — that endpoint embeds the apprentice teacher/student model inappropriately for reeve's semantics.
2. Reeve runs an instance of the apprentice service per environment (one instance, multi-tenant via apprentice's task-registry — each tenant becomes a "task" in apprentice terms, or each (tenant, action_class) becomes a task).
3. Reeve's `src/apprentice/client.ts` calls a *narrower* set of apprentice's HTTP endpoints, mostly `/v1/events` (to feed labeled examples) and `/v1/status` (to query phase state).
4. The agent draft / operator approval loop — the part that makes reeve's phase model unique — lives in reeve's hypervisor, not in apprentice.

## Concrete Interfaces

Reeve's `src/apprentice/interface.ts` defines the contract reeve uses. The v0 implementation (`claude-only.ts`) ignores apprentice entirely and routes everything through Claude. The v0.5 implementation (`client.ts`) calls into a deployed apprentice service.

```typescript
// src/apprentice/interface.ts

export interface LabeledExample {
  tenantId: string;
  actionClass: ActionClass;          // routine | standard | sensitive | restricted
  input: AgentContext;               // the state slice the agent reasoned over
  draftOutput: AgentAction;          // what the agent proposed
  finalOutput: AgentAction;          // what the operator approved (may equal draft, or be edited)
  label: 'approved' | 'edited' | 'rejected';
  editDistance?: number;             // for edited; structural diff
  rejectReason?: string;
  timestamp: Date;
  eventId: string;                   // links to event log entry
}

export interface PhaseState {
  tenantId: string;
  actionClass: ActionClass;
  currentPhase: 1 | 2 | 3;
  correlation: number | null;        // null in Phase 1 (no shadow comparison yet)
  rollingWindowSize: number;
  examplesAccumulated: number;
  promotedAt: Date | null;
  regressedAt: Date | null;
}

export interface ApprenticeIntegration {
  // Submit a labeled example from the event log to the apprentice service.
  // The apprentice service stores it, updates rolling correlation, and may
  // signal a phase transition via the next status read.
  submitLabeledExample(example: LabeledExample): Promise<void>;

  // Get current phase state for (tenant, action class). Used by the hypervisor
  // to decide whether to ship, queue for review, or run shadow comparison.
  getPhaseState(tenantId: string, actionClass: ActionClass): Promise<PhaseState>;

  // In Phase 2, the hypervisor calls this to log the correlation pair: agent's
  // proposed action and the operator's final action. The apprentice service
  // computes the score using a registered evaluator and updates the rolling window.
  recordCorrelationPair(
    tenantId: string,
    actionClass: ActionClass,
    agentDraft: AgentAction,
    operatorFinal: AgentAction
  ): Promise<{score: number; rollingCorrelation: number}>;

  // Force a phase regression — used when the regression-detector fires.
  // The apprentice service persists the regression event.
  regressPhase(
    tenantId: string,
    actionClass: ActionClass,
    reason: string
  ): Promise<void>;
}
```

## Mapping to Apprentice's Existing Endpoints

| Reeve method | Apprentice endpoint | Notes |
|---|---|---|
| `submitLabeledExample` | `POST /v1/events` (event_type=`training_example_stored`) | Apprentice's audit log already records this shape; reeve uses the existing channel. |
| `getPhaseState` | `GET /v1/status/{skill}` where `skill = ${tenantId}:${actionClass}` | Apprentice already exposes per-task phase state; reeve composes the skill name from tenant + action class. |
| `recordCorrelationPair` | `POST /v1/run` with both responses provided + a custom evaluator | Apprentice's run endpoint accepts an "external mode" where both responses are provided rather than computed. Verify this works as expected; if not, add. |
| `regressPhase` | `POST /v1/feedback` with negative signal | Apprentice's feedback endpoint exists; verify it triggers regression. |

The "verify this works" notes are real open questions to validate before v0.5 sprint begins. Apprentice's API may not expose all of these in the shape reeve needs; if not, the apprentice repo gets a small upstream PR.

## What Apprentice Doesn't Have That Reeve Needs

Reeve's phase model adds two things apprentice doesn't currently expose:

### 1. Per-Action-Class Confidence Within a Tenant

Apprentice's task-registry treats each task as a single phase-tracked unit. Reeve needs phase tracking per `(tenant_id, action_class)` — the tenant's scheduling apprentice may be Phase 3 while their pricing apprentice is still Phase 1.

**Approach**: encode the action class into the apprentice "skill" name (`bobs-plumbing:scheduling`, `bobs-plumbing:pricing`). This works without upstream changes; some loss of ergonomics but no functional gap.

### 2. Operator Edit Distance as a Correlation Signal

Apprentice's evaluators score `local_response` vs. `remote_response`. Reeve's natural signal is structural distance between `agent_draft` and `operator_final` — how much did the operator have to edit?

**Approach**: register a custom evaluator (`apprentice` supports custom evaluators via Python dotted path). Reeve provides an `edit_distance_evaluator.py` plugin that apprentice loads. The evaluator returns 1.0 when draft equals final, lower as edit distance grows, with a penalty for outright rejection.

This is upstream work in the apprentice repo — adding a `reeve_edit_distance_evaluator` to the evaluators package, or shipping it in reeve and deploying alongside apprentice as a Python plugin.

## Deployment Model

For v0.5+:

- One apprentice service deployed alongside reeve's Fly.io machine (separate process or separate Fly machine).
- Apprentice is multi-tenant via its task registry; each `(tenant, action_class)` becomes a task.
- Apprentice's local-model component is unused in v0.5 — reeve's "apprentice" is Claude with progressive prompt-engineering, not a fine-tuned SLM. The apprentice phase machinery is what's used; the local-model machinery sits idle until v1+ when fine-tuned SLMs become a real cost reduction lever.
- Apprentice's training_data_store collects reeve's labeled examples; the fine_tuning_orchestrator is dormant until v1+.

In v1+, when the per-tenant labeled corpus is large enough that fine-tuning becomes a real lever, reeve activates apprentice's full machinery — local LoRA fine-tunes per tenant, traffic routing between local and Claude, the cost savings apprentice was originally designed for.

## What Reeve Owns vs. What Apprentice Owns

| Concern | Owner |
|---|---|
| Agent draft generation | Reeve (Claude API call from agent role) |
| Operator review queue UI | Reeve |
| Approve/edit/reject event capture | Reeve (event log) |
| Labeled example submission to apprentice | Reeve (apprentice client) |
| Rolling correlation per (tenant, action class) | Apprentice |
| Phase state per (tenant, action class) | Apprentice |
| Phase transition logic + regression detection | Apprentice |
| Custom evaluator (edit distance) | Reeve (plugin loaded by apprentice) |
| Apprentice service deployment + monitoring | Reeve ops |
| Future fine-tuned SLM serving (v1+) | Apprentice |

## Sequencing

| Time | Work |
|---|---|
| v0 (months 1-6) | No apprentice integration. Reeve's hypervisor implements Phase 1 only. Every agent action queues for review. |
| Apprentice prep (months 4-7, parallel with v0 stabilization) | Validate apprentice's HTTP API supports the four reeve methods above. Submit upstream PRs to apprentice repo if any endpoint is missing or has wrong shape. Prototype a custom edit-distance evaluator and verify apprentice loads it. |
| v0.5 sprint kickoff (month 7-8) | Apprentice deployment alongside reeve. Reeve's `src/apprentice/client.ts` replaces `claude-only.ts`. Hypervisor begins consulting apprentice for phase state. Phase 2 mechanics live for one tenant on one action class. |
| v0.5 ship gate (month 10-11) | At least one tenant has at least one action class running in Phase 2 with stable correlation above the graduation threshold for 30 consecutive days. |
| v1 (months 16-21) | Phase 3 rollout for routine + standard classes across all live tenants. Regression-detection fallback verified. |
| v1+ | If per-tenant fine-tuned SLMs become cost-justified, activate apprentice's full local-model machinery. |

## Open Questions

These should be resolved before the v0.5 sprint kickoff, ideally during the months-4-7 apprentice-prep window:

- **Does apprentice's `/v1/run` endpoint support providing both responses externally?** Reeve needs to record correlation pairs (agent_draft, operator_final) without apprentice itself making either call. If not, this is the upstream PR most likely to be needed.
- **Does apprentice's task registry scale to thousands of tasks?** With N tenants × M action classes, reeve will register many tasks. Apprentice's design assumes tens of tasks per instance. Verify; if there's a soft limit, address by sharding apprentice instances or by reorganizing task naming.
- **Does apprentice's PII tokenization pipeline interfere with reeve's labeled examples?** Reeve labeled examples include real customer-message content. Apprentice's PII tokenization may scrub fields reeve needs preserved for training. Confirm the scrub-then-restore behavior matches what reeve needs, or configure apprentice to skip PII handling for reeve's flow (since reeve already handles PII at its own boundary per the operations runbook).
- **What's the right "task" abstraction for reeve's needs?** Is a "skill" per `(tenant, action_class)` (potentially thousands of skills), per action class (just five skills, with tenant scoping inside the input), or some hybrid? The choice affects how reeve queries phase state and how apprentice's correlation tracking works at the per-tenant level.
- **Should apprentice export a Python library mode that reeve calls directly via subprocess or sidecar, rather than HTTP?** Reduces network latency on the hot path (every agent decision queries phase state). Probably not worth it in v0.5; reconsider in v1.

## Why This Plan De-risks v0.5

The original sketch left v0.5 dependent on a months-long upstream design discussion. This plan replaces that risk with a smaller, more concrete set of upstream items:

- A small set of identified PRs to apprentice (probably 1-3) to align endpoint shapes.
- A custom evaluator plugin that reeve provides.
- A deployment exercise (one Fly.io app for apprentice).

None of these is a research project. Each is a sprint or two of focused work, scoped against apprentice's existing design. The v0.5 ship gate becomes achievable on the timeline in [build-plan.md](build-plan.md) rather than slipping by a quarter.
