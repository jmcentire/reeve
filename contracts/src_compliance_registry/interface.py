# === Compliance Component Registry (src_compliance_registry) v1 ===
#  Dependencies: ../domain/compliance
# Module-load registration system for compliance component declarations. Maintains an in-memory map of component IDs to ComplianceComponentSpec metadata. Production code never mutates the registry after bootstrap; tests can reset state via __test_clearComplianceRegistry. This stores static component metadata only; per-tenant activation state lives in src.persistence.tenant_compliance.

# Module invariants:
#   - components Map keys are always equal to the .id field of their corresponding ComplianceComponentSpec values
#   - Each component id appears at most once in the registry
#   - Registry is mutated only during bootstrap (or in tests via __test_clearComplianceRegistry)
#   - All registered specs are immutable after registration

class ComplianceComponentSpec:
    """Compliance component specification metadata (imported from domain layer)"""
    id: string                               # required, Unique component identifier

def registerComplianceComponent(
    spec: ComplianceComponentSpec,
) -> void:
    """
    Register a compliance component specification in the global registry. Throws if component with same id is already registered.

    Preconditions:
      - spec.id must not already exist in the registry

    Postconditions:
      - components map contains spec.id mapped to spec
      - Registry size increases by 1

    Errors:
      - DuplicateComponentId (Error): components.has(spec.id) returns true
          message: compliance-registry: component '{spec.id}' already registered

    Side effects: Mutates global components Map
    Idempotent: no
    """
    ...

def __test_clearComplianceRegistry() -> void:
    """
    Clear all entries from the compliance registry. Exported for tests that want to reset registry state. Should never be called in production code.

    Postconditions:
      - components map is empty
      - All previously registered components are removed

    Side effects: Clears global components Map
    Idempotent: yes
    """
    ...

def listComplianceComponents() -> readonly ComplianceComponentSpec[]:
    """
    Return all registered compliance component specifications, sorted alphabetically by component id.

    Postconditions:
      - Returns array of all specs in registry
      - Array is sorted by spec.id in ascending lexicographic order
      - Returned array is a new copy (mutations do not affect registry)

    Side effects: none
    Idempotent: yes
    """
    ...

def getComplianceComponent(
    id: string,
) -> ComplianceComponentSpec | undefined:
    """
    Retrieve a compliance component specification by its unique id. Returns undefined if component is not registered.

    Postconditions:
      - If id exists in registry, returns the associated ComplianceComponentSpec
      - If id does not exist in registry, returns undefined

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ComplianceComponentSpec', 'registerComplianceComponent', 'Error', '__test_clearComplianceRegistry', 'listComplianceComponents', 'getComplianceComponent']
