// Slice 0.5 aggregator. Reads latest component observations, folds into
// a StackState (worst-state per component across instances), and derives
// a DegradedMode.
//
// Worst-state-wins logic: if instance A reports baton='healthy' and
// instance B reports baton='unreachable', the aggregator records baton
// as 'unreachable'. Reasoning: if even one instance can't reach baton,
// users routed to that instance are degraded; cluster-wide we accept
// the degraded mode rather than pretending the healthy instances are
// the whole story.

import type { ComponentHealthRow } from '../../persistence/stack-health.js';
import type { ComponentState, DegradedMode, StackComponent, StackState } from './types.js';

// Severity ranking; higher = worse. Aggregator picks the max across
// instances per component.
const SEVERITY: Readonly<Record<ComponentState, number>> = {
  healthy: 0,
  cold: 1, // not provisioned; advisory
  lagging: 2,
  backpressured: 3,
  unreachable: 4,
};

function isKnownState(state: string): state is ComponentState {
  return state in SEVERITY;
}

function worse(a: ComponentState, b: ComponentState): ComponentState {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}

const KNOWN_COMPONENTS: ReadonlySet<StackComponent> = new Set([
  'baton',
  'sentinel',
  'tessera',
  'apprentice',
  'ledger',
  'chronicler',
  'pg',
  'pg-boss',
]);

// Fold per-instance observations into one StackState. Components not
// reported by any instance are absent from the StackState (the
// aggregator treats absent as 'cold' = not provisioned).
export function foldObservations(rows: readonly ComponentHealthRow[]): StackState {
  const result: StackState = {};
  for (const row of rows) {
    if (!KNOWN_COMPONENTS.has(row.component as StackComponent)) {
      // Forward-compat: unknown components are recorded but don't
      // affect mode derivation.
      continue;
    }
    const component = row.component as StackComponent;
    // Unknown states are treated as 'unreachable' (fail-closed).
    const state: ComponentState = isKnownState(row.state) ? row.state : 'unreachable';
    const existing = result[component];
    result[component] = existing ? worse(existing, state) : state;
  }
  return result;
}

// Derive DegradedMode from a StackState. The mapping is intentionally
// explicit (a switch-style cascade) rather than a table — each branch
// has a runbook and the precedence matters when multiple components
// are unhealthy at once.
//
// Precedence (highest to lowest):
//   1. emergency-readonly: pg unreachable (the DB itself is gone)
//   2. manual-only: 2+ critical components unreachable
//   3. classification-fail-closed: ledger unreachable
//   4. audit-degraded: tessera lagging or unreachable
//   5. baton-paused: baton unreachable / backpressured (canary signals lost)
//   6. safe: everything else
export function deriveMode(state: StackState): DegradedMode {
  // 1. PG itself is the DB. If pg is unreachable, the system can't even
  // process requests reliably; flip to readonly so we don't accept
  // writes that would fail mid-transaction.
  if (state.pg === 'unreachable') return 'emergency-readonly';

  // 2. Count critical-down components. Two or more = manual-only.
  const criticalDown = (
    [
      state.baton === 'unreachable',
      state.tessera === 'unreachable',
      state.ledger === 'unreachable',
      state.sentinel === 'unreachable',
    ].filter(Boolean) as boolean[]
  ).length;
  if (criticalDown >= 2) return 'manual-only';

  // 3-5. Single-component degraded modes.
  if (state.ledger === 'unreachable') return 'classification-fail-closed';
  if (state.tessera === 'unreachable' || state.tessera === 'lagging') return 'audit-degraded';
  if (state.baton === 'unreachable' || state.baton === 'backpressured') return 'baton-paused';

  return 'safe';
}

// Apply cooldown logic: if the new derived mode is "better" (less
// severe) than the previous mode, AND cooldown hasn't expired, hold
// the previous mode. This is the V1 anti-flap mechanism.
//
// Severity ordering for modes (higher = worse):
const MODE_SEVERITY: Readonly<Record<DegradedMode, number>> = {
  safe: 0,
  'baton-paused': 1,
  'audit-degraded': 2,
  'classification-fail-closed': 3,
  'manual-only': 4,
  'emergency-readonly': 5,
};

export function applyCooldown(args: {
  previousMode: DegradedMode;
  previousChangedAt: Date;
  newDerivedMode: DegradedMode;
  cooldownMs: number;
  now: Date;
}): { mode: DegradedMode; cooldownActive: boolean } {
  const newSeverity = MODE_SEVERITY[args.newDerivedMode];
  const prevSeverity = MODE_SEVERITY[args.previousMode];
  const isUpgrade = newSeverity < prevSeverity;
  if (!isUpgrade) {
    // Downgrade or same — apply instantly. (Worst-case wins; user
    // safety > availability.)
    return { mode: args.newDerivedMode, cooldownActive: false };
  }
  const elapsed = args.now.getTime() - args.previousChangedAt.getTime();
  if (elapsed < args.cooldownMs) {
    // Still in cooldown — hold the worse mode.
    return { mode: args.previousMode, cooldownActive: true };
  }
  return { mode: args.newDerivedMode, cooldownActive: false };
}
