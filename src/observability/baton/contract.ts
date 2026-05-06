// Slice 4 (covenant) wiring for slice 3 (Baton emit). Validates the
// BatonEvent shape BEFORE the HTTP POST to Baton, so a programmer error
// (forgot a field, used a malformed event_type) doesn't reach the wire.
//
// Per sim's slice-4 review: the contract on emitted Baton events is the
// FIRST useful covenant caller — validates Reeve's OWN outputs.

import { registerContract } from '../../covenant/index.js';
import { BatonEventSchema } from './types.js';

export const BATON_EVENT_CONTRACT_ID = 'reeve.baton.event.shape';

let registered = false;

// Register the BatonEvent contract once. Called by the slice-3
// emitToBaton path so callers don't have to register manually. Safe to
// invoke multiple times.
export function registerBatonEventContract(): void {
  if (registered) return;
  registerContract({
    id: BATON_EVENT_CONTRACT_ID,
    request: BatonEventSchema,
    policy: {
      dev: { in: 'strict-reject', out: 'log-only' },
      test: { in: 'strict-reject', out: 'log-only' },
      // Egress contract — strict-reject in staging too. We control both
      // sides; a malformed BatonEvent is always our bug.
      staging: { in: 'strict-reject', out: 'log-only' },
      prod: { in: 'strict-reject', out: 'log-only' },
    },
    budget: {
      windowMs: 5 * 60_000,
      maxViolations: 10,
      // If we're emitting bad shapes 10+ times in 5 minutes, page someone.
      onExhaust: { kind: 'page-operator' },
    },
  });
  registered = true;
}

// Test-only: clear registration so each test can re-register.
export function __test_resetBatonEventContractRegistration(): void {
  registered = false;
}
