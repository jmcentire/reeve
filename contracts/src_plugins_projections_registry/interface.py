# === Projection Registry (src_plugins_projections_registry) v1 ===
#  Dependencies: ../../domain/types
# Registry for managing named projections - pure read functions that provide plugins with read-only, tenant-scoped views of Reeve's state. Enforces PII-tier access controls (T0/T1/T2) and prevents cross-tenant reads. Projections are registered by name and consumed through manifest-checked runtime access.

# Module invariants:
#   - projections Map keys always match the 'name' field of their corresponding ProjectionDefinition values
#   - No two ProjectionDefinition objects in the registry share the same name
#   - All registered projections have minimumTier values of exactly 'T0', 'T1', or 'T2'
#   - Registry state persists across function calls (module-level singleton)
#   - Projections are pure read functions - they never mutate state (enforced by convention, not by code)

TenantId = primitive  # Unique identifier for a tenant (imported from domain/types)

ProjectionFn = primitive  # Function signature for projection implementations. Takes tenant context and args; returns a Promise of unknown shape. Must be pure read function that respects RLS.

class ProjectionDefinition:
    """Complete definition of a projection including name, description, minimum tier, and implementation function"""
    name: string                             # required, Dot-separated name following convention: <area>.<view> or <plugin-id>.<area>.<view>
    description: string                      # required, Operator-readable description shown in install UI to explain what data plugin requests access to
    minimumTier: string                      # required, custom(value in ['T0', 'T1', 'T2']), Minimum tier required to consume projection: T0 (metadata), T1 (PII/message bodies), T2 (financial/health)
    fn: ProjectionFn                         # required, The actual projection implementation function

def registerProjection(
    def: ProjectionDefinition,
) -> void:
    """
    Registers a new projection in the global registry. Throws error if a projection with the same name already exists.

    Preconditions:
      - def.name must not already be registered in the projections map

    Postconditions:
      - projections map contains def under key def.name
      - Future calls to getProjection(def.name) will return def

    Errors:
      - DuplicateProjection (Error): projections.has(def.name) === true
          message: projection-registry: '{def.name}' already registered

    Side effects: Mutates global projections Map by adding new entry
    Idempotent: no
    """
    ...

def __test_clearProjectionRegistry() -> void:
    """
    Clears all registered projections from the registry. Exported for test isolation only.

    Postconditions:
      - projections map is empty
      - projections.size === 0

    Side effects: Clears global projections Map
    Idempotent: yes
    """
    ...

def getProjection(
    name: string,
) -> ProjectionDefinition | undefined:
    """
    Retrieves a projection definition by name. Returns undefined if not found.

    Postconditions:
      - If name exists in registry, returns corresponding ProjectionDefinition
      - If name does not exist, returns undefined
      - Does not modify registry state

    Side effects: none
    Idempotent: yes
    """
    ...

def listProjections() -> readonly ProjectionDefinition[]:
    """
    Returns all registered projections sorted alphabetically by name.

    Postconditions:
      - Returns array of all ProjectionDefinition objects in registry
      - Array is sorted by name using localeCompare
      - Array is a new copy (does not expose internal Map)

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ProjectionDefinition', 'registerProjection', 'Error', '__test_clearProjectionRegistry', 'getProjection', 'listProjections']
