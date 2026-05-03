# === Hypervisor Phase Management (src_hypervisor_phase) v1 ===
#  Dependencies: ../domain/types.js, ./decision.js
# Per-tenant per-action-class phase state management. v0 hardcodes Phase 1 across the board (every action queues for review, no exceptions). The module signature is designed to remain stable when v0.5 introduces apprentice mode and per-action-class phase advancement.

# Module invariants:
#   - In v0 implementation, getCurrentPhase always returns 1
#   - Function signature is stable across v0 → v0.5 migration
#   - Input parameters are ignored in v0 (indicated by underscore prefix)

TenantId = primitive  # Tenant identifier type imported from domain/types

Phase = primitive  # Phase number type imported from hypervisor/decision. In v0 this is the number 1.

async def getCurrentPhase(
    _tenantId: TenantId,
    _actionType: string,
) -> Promise<Phase>:
    """
    Returns the current phase for a given tenant and action type. In v0 implementation, always returns Phase 1 regardless of input parameters.

    Postconditions:
      - Returns Phase 1 (hardcoded constant)
      - Return value is always 1 in v0 implementation

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['getCurrentPhase']
