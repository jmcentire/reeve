// Slice 6.5 — sub-threshold trace sampling types.

export type TraceEntryOutcome = 'ok' | 'fallback' | 'budget_exceeded' | 'error' | 'noop';

// One entry recorded per nested operation within a sampled trace.
// Aegis appends one of these per wrapped call; covenant could append
// one per validation; baton emit appends one per emit.
export type TraceEntry = {
  readonly component: string; // e.g., 'reeve.adapters.llm'
  readonly op: string; // e.g., 'anthropic.messages.create'
  readonly elapsedMs: number;
  readonly outcome: TraceEntryOutcome;
  readonly tenantId?: string;
  // Free-form additional details (error message, budget exceeded, etc.).
  readonly detail?: Readonly<Record<string, unknown>>;
};

export type SampledTrace = {
  readonly id: string;
  readonly tenantId: string | null;
  readonly op: string;
  readonly correlationId: string | null;
  readonly outcome: string;
  readonly elapsedMs: number;
  readonly entries: readonly TraceEntry[];
  readonly startedAt: Date;
  readonly endedAt: Date;
};
