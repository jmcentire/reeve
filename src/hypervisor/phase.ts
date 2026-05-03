// Per-tenant per-action-class phase state. v0 hardcoded Phase 1
// across the board (every action queues for review). v0.5 introduces
// the apprentice as the source of truth for phase progression.
//
// Mapping from apprentice's 5-phase progression to reeve's 3-phase
// disposition:
//
//   apprentice phase_0 / phase_1 / phase_2 -> reeve Phase 1
//     Cold-start through canary. The local model isn't yet trusted
//     enough to ship anything; every action queues for the operator.
//
//   apprentice phase_3                      -> reeve Phase 2
//     Local model is the primary; frontier is fallback. Routine
//     actions ship after a confidence check; standard queues for
//     review; sensitive blocks or escalates.
//
//   apprentice phase_4                      -> reeve Phase 3
//     Local model is autonomous on the routine class. Routine ships
//     unconditionally; standard ships above threshold; sensitive +
//     restricted still queue. Spot-check sampling continues.
//
// When apprentice is not configured (APPRENTICE_REEVE_BASE_URL unset
// or the service is unreachable) reeve falls back to Phase 1 for
// every (tenant, action_type) — fail-closed.

import { ApprenticeError, getApprenticeClient, skillNameFor } from '../apprentice/index.js';
import type { ApprenticePhase } from '../apprentice/index.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import type { Phase } from './decision.js';

export async function getCurrentPhase(tenantId: TenantId, actionType: string): Promise<Phase> {
  const skill = skillNameFor(tenantId, actionType);
  const client = getApprenticeClient();
  try {
    const status = await client.getSkillStatus(skill);
    if (status === null) {
      // Skill not yet registered with apprentice — first time the
      // hypervisor has classified this (tenant, action_type). Fall
      // back to Phase 1; once the receptionist runs and the operator
      // decides, apprentice will see its first feedback.
      return 1;
    }
    return mapApprenticePhaseToReevePhase(status.phase);
  } catch (err) {
    if (err instanceof ApprenticeError) {
      logger.debug(
        { tenantId, actionType, status: err.status, endpoint: err.endpoint },
        'apprentice unreachable; defaulting to Phase 1',
      );
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        { tenantId, actionType, err: msg },
        'apprentice phase lookup threw; defaulting to Phase 1',
      );
    }
    // Fail-closed: queue every action when the phase oracle is down.
    return 1;
  }
}

export function mapApprenticePhaseToReevePhase(phase: ApprenticePhase): Phase {
  switch (phase) {
    case 'phase_0':
    case 'phase_1':
    case 'phase_2':
      return 1;
    case 'phase_3':
      return 2;
    case 'phase_4':
      return 3;
  }
}
