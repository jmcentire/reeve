# === Vertical Archetype Catalog (src_domain_vertical-catalog) v1 ===
# Declarative metadata catalog for small business vertical archetypes. Maintains registry of business types (plumbing, HVAC, salon, etc.) with operational shape, typical services, pricing units, compliance requirements, and operator policies. Intentionally non-load-bearing: used for onboarding defaults, UI display, and compliance suggestions without creating industry-specific code paths. Module-level state initialized at import time with 25+ canonical vertical definitions.

# Module invariants:
#   - archetypes Map is initialized as empty and populated via registerVertical calls at module load time
#   - Each vertical ID in the registry is unique (enforced by registerVertical)
#   - Module registers 25+ canonical verticals at import time: plumbing, hvac, electrical, handyman, garage_door, roofing, painting, pest_control, mobile_mechanic, locksmith, landscaping, cleaning, salon, grooming, therapy, tutoring, appliance_repair, mobile_detailing, septic, well_water, masonry, deck_building, general_services
#   - general_services is the fallback vertical with minimal defaults for unknown business types
#   - All registered verticals contain non-empty id, label, and description fields
#   - typicalServices may be empty array for unfamiliar verticals
#   - Module-level state is immutable after module initialization completes (except via __test_clearVerticalCatalog)
#   - The catalog is intentionally non-load-bearing: no code paths fork on vertical id values

PricingUnit = flat | per_hour | per_visit | per_session | per_room | per_square_foot | per_minute_emergency | per_dog_size | per_student | parts_plus_labor | tiered_by_complexity

class VerticalShape:
    """Operational shape flags read by Scheduler agent to bias planning (e.g., route-based verticals get tighter clustering)."""
    multiResource: boolean                   # required, Multiple workers with their own calendars (salon, tutoring, multi-truck plumbing). Drives multi-resource booking UX.
    routeBased: boolean                      # required, Worker drives between customer locations (mobile groomer, plumber, mobile mechanic). Drives route-clustering bias.
    recurring: boolean                       # required, Recurring sessions are the norm (tutoring, therapy, salon repeat-cycles). Drives proactive rebook reminders.
    emergencyEligible: boolean               # required, Emergency/after-hours surcharges are part of the model (plumbing, locksmith, pest control). Drives review-class for off-hours pricing escalation.
    householdCustomer: boolean               # required, Customer record is a household, not an individual (tutoring with parent-payer dynamic). Drives per-tenant household model.
    regulated: boolean                       # required, Standardly regulated; one or more compliance components are typically active. Drives the onboarder's regulatory walkthrough.

class VerticalArchetype:
    """Complete specification of a business vertical archetype: identity, typical services, pricing, operational shape, compliance requirements, and common operator policies."""
    id: string                               # required, Snake_case identifier matching the value the onboarder records on tenant_onboarding_state.step_data.vertical.
    label: string                            # required, Operator-readable label. Used in UI; matches the way an operator describes their business in plain English.
    description: string                      # required, One-line description for the operator UI catalog page.
    canonicalScenario: string = None         # optional, The example operator scenario this archetype models. Optional; not every vertical has a documented scenario.
    typicalServices: readonly string[]       # required, Typical services the onboarder offers as a starting list. The operator confirms/edits/adds. Empty array for unfamiliar verticals.
    typicalPricingUnits: readonly PricingUnit[] # required, Common pricing units for this vertical.
    shape: VerticalShape                     # required, Operational characteristics that drive scheduler and UI behavior.
    suggestedComplianceComponents: readonly string[] # required, Compliance component ids (matches docs/compliance-components.md catalog: 'hipaa', 'tcpa', 'ccpa', 'fdcpa', 'pci_dss', 'gdpr', 'state_contractor_licensing', etc.). The compliance framework activates these for a tenant; this list is just a suggestion the onboarder uses to drive detection questions.
    commonOperatorPolicies: readonly string[] # required, Soft directives commonly heard from operators in this vertical. Surfaced by the onboarder as 'operators in your space often have rules like these — want any of them as policies?' Each is a human-readable statement; a real policy lands via the operator-facing agent's propose_tenant_policy flow if accepted.

def registerVertical(
    def: VerticalArchetype,
) -> void:
    """
    Register a new vertical archetype in the module-level catalog. Called at module initialization to populate the registry with canonical vertical definitions. Enforces uniqueness of vertical IDs.

    Preconditions:
      - def.id must not already exist in the archetypes registry

    Postconditions:
      - archetypes Map contains the new entry keyed by def.id
      - Future calls to getVertical(def.id) will return the registered archetype
      - Future calls to listVerticals() will include the registered archetype

    Errors:
      - DuplicateVerticalId (Error): archetypes.has(def.id) is true
          message: vertical-catalog: archetype '{id}' already registered

    Side effects: Mutates module-level archetypes Map
    Idempotent: no
    """
    ...

def __test_clearVerticalCatalog() -> void:
    """
    Clear all registered vertical archetypes from the catalog. Exported for tests that want to reset registry state. Production code never calls this.

    Postconditions:
      - archetypes Map is empty
      - listVerticals() returns empty array
      - getVertical() returns undefined for any id

    Side effects: Mutates module-level archetypes Map, removing all entries
    Idempotent: no
    """
    ...

def listVerticals() -> readonly VerticalArchetype[]:
    """
    Return all registered vertical archetypes, sorted alphabetically by ID. Provides complete catalog snapshot for UI display and onboarder selection.

    Postconditions:
      - Returned array contains all verticals in the archetypes Map
      - Returned array is sorted lexicographically by id field
      - Returned array is read-only (no modifications affect the registry)

    Side effects: none
    Idempotent: no
    """
    ...

def getVertical(
    id: string,
) -> VerticalArchetype | undefined:
    """
    Retrieve a specific vertical archetype by its snake_case identifier. Used by onboarder when operator selects a vertical, and by compliance framework to fetch suggested components.

    Postconditions:
      - If id exists in registry, returns the corresponding VerticalArchetype
      - If id does not exist in registry, returns undefined
      - Returned object is the actual registry entry (not a copy)

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PricingUnit', 'VerticalShape', 'VerticalArchetype', 'registerVertical', 'Error', '__test_clearVerticalCatalog', 'listVerticals', 'getVertical']
