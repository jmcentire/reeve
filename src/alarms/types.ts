// Slice 6 — alarm-as-code types. Sim-vetted V1.

export type AlarmQueryResult = {
  // The numeric value evaluated by the predicate (e.g., violation count).
  readonly value: number;
  // Optional context for the operator (which tenants, which endpoints).
  readonly detail?: string;
};

// What runs when the alarm trips. The dispatcher resolves these to
// concrete actions (Baton emit / witness page / log only).
export type AlarmAction =
  | { readonly kind: 'log-only' }
  | { readonly kind: 'emit-baton'; readonly eventType: string }
  | { readonly kind: 'page-operator' };

export type AlarmDefinition = {
  // Stable unique id; doubles as alarm_state primary key.
  readonly id: string;
  readonly description: string;
  // Query the world. Wrapped in aegis budget by the runner; if the
  // query itself times out, that's a meta-alarm signal.
  readonly query: () => Promise<AlarmQueryResult>;
  // True = alarm trips. Pure function on the query value.
  readonly predicate: (value: number) => boolean;
  readonly action: AlarmAction;
  // Minimum time between dispatches even if alarm continues to trip.
  // Sim-vetted: cooldown gates RE-FIRE only after cleared + cooldown.
  // While currently firing (cleared_at IS NULL), all dispatches
  // suppress regardless of cooldown.
  readonly cooldownMs: number;
};

export type AlarmRunReport = {
  readonly alarmId: string;
  readonly value: number;
  readonly tripped: boolean;
  // 'fired' = action dispatched this run
  // 'suppressed' = alarm tripped but a prior fire is still active
  // 'cooldown' = cleared but cooldown still in effect
  // 'cleared' = predicate flipped to false; cleared_at set
  // 'noop' = predicate false and not previously firing
  // 'query_timeout' = aegis budget exhausted; meta-signal
  // 'query_error' = query failed before the budget elapsed
  // 'delivery_retried' = a prior page failed before delivery confirmation
  // 'dispatch_failed' = alarm state is durable but its action still needs retry
  readonly outcome:
    | 'fired'
    | 'delivery_retried'
    | 'dispatch_failed'
    | 'suppressed'
    | 'cooldown'
    | 'cleared'
    | 'noop'
    | 'query_timeout'
    | 'query_error';
  readonly elapsedMs: number;
  readonly error?: string;
};
