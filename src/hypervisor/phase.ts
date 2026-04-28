// Per-tenant per-action-class phase state. v0 hardcodes Phase 1 across
// the board: every action queues for review, no exceptions. v0.5
// introduces the apprentice and per-action-class phase advancement;
// this module's signature stays stable so the v0.5 lift is just
// swapping the implementation.

import type { TenantId } from '../domain/types.js';
import type { Phase } from './decision.js';

export async function getCurrentPhase(_tenantId: TenantId, _actionType: string): Promise<Phase> {
  // v0: every (tenant, action_type) is Phase 1.
  return 1;
}
