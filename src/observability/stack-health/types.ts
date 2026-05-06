// Slice 0.5 — degraded-mode state machine types. Sim-vetted V1.
//
// PASSIVE design: each call site emits a ComponentHealth observation
// when it succeeds or fails. The aggregator reads the latest observation
// per (instance, component) and derives a DegradedMode.
//
// V1 components: this list is the AGGREGATOR'S known set. The
// component_health table accepts arbitrary strings (forward compat);
// the aggregator treats unknown components as advisory and unknown
// states as 'unhealthy' (fail-closed).

// Components the aggregator knows about. Other slices add to this list
// as they wire passive observation.
export type StackComponent =
  | 'baton'
  | 'sentinel'
  | 'tessera'
  | 'apprentice'
  | 'ledger'
  | 'chronicler'
  | 'pg'
  | 'pg-boss';

// Per-component state vocabulary. Components don't need to use all
// values; the aggregator's logic only branches on a subset.
export type ComponentState =
  | 'healthy'
  | 'unreachable' // can't connect / connection refused
  | 'backpressured' // can connect, returning 5xx or queue full
  | 'lagging' // can connect, slow (above latency budget)
  | 'cold'; // not provisioned in this environment (not a failure)

// The derived mode that drives application behavior. Each value has a
// distinct contract — application code MUST handle each explicitly,
// not catch-all on a "is it safe?" boolean. The runbook lives in
// docs/production-stability/runbooks/degraded-mode-{value}.md.
export type DegradedMode =
  | 'safe' // all green; normal operation
  | 'baton-paused' // canary auto-promote suspended
  | 'audit-degraded' // tessera lagging; appends queue
  | 'classification-fail-closed' // ledger down; reject classified writes
  | 'manual-only' // multiple components down; block deploys
  | 'emergency-readonly'; // critical; flip to read-only globally

// Snapshot of every known component's last-observed state, used as
// input to deriveMode and stored as forensic context on system_mode.
// Components NOT in the snapshot are treated as 'cold' (not provisioned)
// rather than 'unhealthy' (defensive: if a component is supposed to be
// in this environment, the call site MUST emit at least one observation
// for it before the aggregator runs).
export type StackState = Partial<Record<StackComponent, ComponentState>>;

// Returned by getSystemMode().
export type SystemModeRead = {
  readonly mode: DegradedMode;
  readonly stackState: StackState;
  readonly derivedAt: Date;
  readonly derivedBy: string;
  // True if the aggregator hasn't updated the singleton in
  // STALENESS_THRESHOLD_MS. Callers should fail-closed when this is
  // true (treat as 'manual-only' regardless of mode value).
  readonly stale: boolean;
};

export const STALENESS_THRESHOLD_MS = 60_000;
export const COOLDOWN_MS = 30_000;
