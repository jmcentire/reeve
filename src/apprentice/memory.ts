// In-memory ApprenticeClient implementation. Used by unit + integration
// tests; exposes the same surface as the HTTP client so production code
// can swap them via `__test_setApprenticeClient(new MemoryApprenticeClient())`.
//
// Fidelity: the memory client tracks per-skill phase + confidence the
// same way the real apprentice does, but with simplified rules:
//   - Each skill starts at phase_0 with confidence 0.0.
//   - submitFeedback updates the rolling confidence based on feedback_type.
//   - Phase progresses on a sliding 50-decision window above 0.85.
//
// This is enough fidelity for the simulation harness and the
// hypervisor's phase-state read paths to be exercised end-to-end
// without standing up the real apprentice service.

import type {
  ApprenticeClient,
} from './client.ts';
import {
  type ApprenticePhase,
  type FeedbackRecord,
  type FeedbackResponse,
  type RunInput,
  type RunResult,
  type SkillName,
  type SkillStatus,
  type StatusReport,
} from './types.ts';

interface SkillState {
  phase: ApprenticePhase;
  decisions: number; // total feedbacks recorded
  rollingScore: number; // EMA of feedback scores
  budgetRemainingUsd: number;
}

const FEEDBACK_SCORE: Record<FeedbackRecord['feedback_type'], number> = {
  accept: 1.0,
  edit: 0.5,
  ai_score: 0.75,
  ignore: 0.25,
  reject: 0.0,
};

const PHASE_PROGRESSION_THRESHOLD = 0.85;
const PHASE_PROGRESSION_MIN_DECISIONS = 50;
const EMA_ALPHA = 0.1;

export class MemoryApprenticeClient implements ApprenticeClient {
  readonly #skills = new Map<SkillName, SkillState>();
  readonly #runs: { request_id: string; skill: SkillName; input: unknown }[] = [];
  #requestCounter = 0;

  async run(input: RunInput): Promise<RunResult> {
    this.#requestCounter += 1;
    const request_id = `mem-${this.#requestCounter}-${Date.now()}`;
    this.#runs.push({ request_id, skill: input.task_name, input: input.input });
    this.#ensureSkill(input.task_name);

    return {
      task_name: input.task_name,
      output: input.input, // memory mode echoes input as output
      source: 'remote',
      status: 'ok',
      request_id,
      duration_ms: 1,
      metadata: {
        model_id: 'memory-stub',
        cost_usd: 0,
        fallback_used: false,
      },
    };
  }

  async submitFeedback(feedback: FeedbackRecord): Promise<FeedbackResponse> {
    const state = this.#ensureSkill(feedback.skill);
    const score = FEEDBACK_SCORE[feedback.feedback_type];
    state.decisions += 1;
    state.rollingScore =
      state.decisions === 1
        ? score
        : state.rollingScore * (1 - EMA_ALPHA) + score * EMA_ALPHA;
    this.#maybeProgressPhase(state);
    return { status: 'recorded', match_score: score };
  }

  async getStatus(): Promise<StatusReport> {
    const tasks: SkillStatus[] = [];
    for (const [task_name, s] of this.#skills) {
      tasks.push({
        task_name,
        confidence: s.rollingScore,
        phase: s.phase,
        budget_remaining_usd: s.budgetRemainingUsd,
      });
    }
    return {
      tasks,
      timestamp: new Date().toISOString(),
    };
  }

  async getSkillStatus(skill: SkillName): Promise<SkillStatus | null> {
    const s = this.#skills.get(skill);
    if (!s) return null;
    return {
      task_name: skill,
      confidence: s.rollingScore,
      phase: s.phase,
      budget_remaining_usd: s.budgetRemainingUsd,
    };
  }

  // ---- Test introspection ----

  __runsFor(skill: SkillName): readonly { request_id: string; input: unknown }[] {
    return this.#runs.filter((r) => r.skill === skill).map((r) => ({
      request_id: r.request_id,
      input: r.input,
    }));
  }

  __setSkillPhase(skill: SkillName, phase: ApprenticePhase): void {
    const s = this.#ensureSkill(skill);
    s.phase = phase;
  }

  __reset(): void {
    this.#skills.clear();
    this.#runs.length = 0;
    this.#requestCounter = 0;
  }

  #ensureSkill(skill: SkillName): SkillState {
    let s = this.#skills.get(skill);
    if (!s) {
      s = {
        phase: 'phase_0',
        decisions: 0,
        rollingScore: 0,
        budgetRemainingUsd: 100,
      };
      this.#skills.set(skill, s);
    }
    return s;
  }

  #maybeProgressPhase(state: SkillState): void {
    if (state.decisions < PHASE_PROGRESSION_MIN_DECISIONS) return;
    if (state.rollingScore < PHASE_PROGRESSION_THRESHOLD) return;
    const next = nextPhase(state.phase);
    if (next) state.phase = next;
  }
}

function nextPhase(p: ApprenticePhase): ApprenticePhase | null {
  switch (p) {
    case 'phase_0':
      return 'phase_1';
    case 'phase_1':
      return 'phase_2';
    case 'phase_2':
      return 'phase_3';
    case 'phase_3':
      return 'phase_4';
    case 'phase_4':
      return null;
  }
}
