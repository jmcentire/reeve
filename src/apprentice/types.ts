// Types for the Apprentice service surface (~/Code/apprentice).
//
// Apprentice is a generic adaptive-distillation framework: every API
// call goes through a routing layer that picks between a frontier
// model (Anthropic, OpenAI), a fine-tuned local model, or both
// (shadow / dual-source comparison). It tracks per-skill confidence
// based on agreement between sources and progresses each skill
// through phases (phase_0 cold-start → phase_1 shadow → phase_2
// canary → phase_3 primary → phase_4 autonomous).
//
// Reeve uses Apprentice as the v0.5+ replacement for direct
// Anthropic calls in the agent loop. Skills are reeve action classes:
// `send_email_reply`, `send_sms_reply`, `propose_appointment`, etc.
// Each tenant carries its own skill phase state via the apprentice
// task name `${tenantId}:${actionClass}`.
//
// Apprentice's HTTP API (`POST /v1/run`, `POST /v1/feedback`,
// `GET /v1/status`) is what this module wraps. All types here are
// the wire shapes; the client in `client.ts` produces and consumes them.

import type { TenantId } from '../domain/types.js';

// ---- Skill name / task name ----

// A skill name in apprentice corresponds to a registered task in the
// consumer's apprentice.yaml. For reeve, the convention is:
//   `${tenantId}:${actionClass}`
// e.g. `2f3a-...:send_email_reply`. This gives every tenant
// per-action-class phase state without sharing training signal across
// tenants (the cross-tenant flow is a v2 deferred decision).
export type SkillName = string & { readonly __brand: 'SkillName' };

export function skillNameFor(tenantId: TenantId, actionClass: string): SkillName {
  return `${tenantId}:${actionClass}` as SkillName;
}

// ---- Phase state ----

// Apprentice's phase progression. The names match apprentice's
// internal taxonomy. Reeve's hypervisor maps these onto its own
// Phase 1 / 2 / 3 dispositions:
//   phase_0, phase_1, phase_2 -> reeve Phase 1 (queue every action)
//   phase_3                    -> reeve Phase 2 (shadow + correlation)
//   phase_4                    -> reeve Phase 3 (autonomous on routine)
export type ApprenticePhase =
  | 'phase_0' // cold-start; no traffic to local model
  | 'phase_1' // shadow; local model runs but doesn't ship
  | 'phase_2' // canary; small percentage of routine traffic to local
  | 'phase_3' // primary; local model is the default, frontier is fallback
  | 'phase_4'; // autonomous; local model ships unchecked except spot-sample

export interface SkillStatus {
  readonly task_name: SkillName;
  readonly confidence: number; // 0.0-1.0
  readonly phase: ApprenticePhase;
  readonly budget_remaining_usd: number;
}

// ---- Run request / response ----

export interface RunInput {
  readonly task_name: SkillName;
  readonly input: Readonly<Record<string, unknown>>;
}

export type RunSource = 'local' | 'remote' | 'dual';
export type RunStatus = 'ok' | 'error' | 'fallback';

export interface RunResult {
  readonly task_name: SkillName;
  readonly output: Readonly<Record<string, unknown>>;
  readonly source: RunSource;
  readonly status: RunStatus;
  readonly request_id: string;
  readonly duration_ms: number;
  readonly metadata: {
    readonly model_id: string;
    readonly cost_usd: number;
    readonly fallback_used: boolean;
  };
}

// ---- Feedback ----

// Operator action on a draft the receptionist proposed. The mapping
// from reeve's review-queue disposition to apprentice feedback type:
//   approved (no edit) -> 'accept'
//   approved (edit)    -> 'edit' with edited_output
//   rejected           -> 'reject'
//   timed-out / unread -> 'ignore'
// 'ai_score' is an apprentice-internal verdict from the dual-source
// comparator, not produced by reeve directly.
export type FeedbackType = 'accept' | 'reject' | 'edit' | 'ignore' | 'ai_score';

export interface FeedbackRecord {
  readonly request_id: string; // matches RunResult.request_id
  readonly skill: SkillName;
  readonly feedback_type: FeedbackType;
  readonly edited_output?: Readonly<Record<string, unknown>>;
  readonly reason?: string;
}

export interface FeedbackResponse {
  readonly status: 'recorded' | 'ignored';
  readonly match_score: number; // numeric translation of feedback_type
}

// ---- Status (cluster-wide) ----

export interface StatusReport {
  readonly tasks: readonly SkillStatus[];
  readonly timestamp: string; // ISO8601
}

// ---- Errors ----

export class ApprenticeError extends Error {
  readonly status: number;
  readonly endpoint: string;

  constructor(args: { message: string; status: number; endpoint: string }) {
    super(args.message);
    this.name = 'ApprenticeError';
    this.status = args.status;
    this.endpoint = args.endpoint;
  }
}
