# === Review Class Registry (src_hypervisor_review-classes) v1 ===
# Registry mapping action types to review classes (routine, standard, sensitive, restricted). Provides default review classifications for built-in action types, supports runtime plugin-contributed overrides, and falls back to 'sensitive' for unknown action types as a fail-safe.

# Module invariants:
#   - UNKNOWN_ACTION_REVIEW_CLASS is always 'sensitive' (fail-safe default)
#   - DEFAULT_REVIEW_CLASS is a compile-time-checked Record mapping every ActionType to a ReviewClass
#   - reviewClassOverlay only contains plugin-contributed action types; built-in ActionType values are never stored in the overlay
#   - defaultReviewClassFor always returns a valid ReviewClass; never undefined or null
#   - Built-in ActionType lookups always take precedence over plugin-registered overlays in defaultReviewClassFor
#   - DEFAULT_REVIEW_CLASS contains exactly 18 action type mappings at v0
#   - Review classes follow Phase 3 auto-shipping rules: routine (unconditional), standard (confidence-gated), sensitive (always queues), restricted (never auto-ships)

ReviewClass = string

ActionType = string

def registerActionTypeReviewClass(
    actionType: string,
    cls: ReviewClass,
) -> void:
    """
    Registers a plugin-contributed action type with its review class in the runtime overlay. Used by plugins at module load to extend the hypervisor's action type vocabulary beyond built-in ActionType values.

    Preconditions:
      - cls must be a valid ReviewClass ('routine' | 'standard' | 'sensitive' | 'restricted')

    Postconditions:
      - reviewClassOverlay contains the mapping actionType -> cls
      - Subsequent calls to defaultReviewClassFor(actionType) will return cls (unless actionType is a built-in ActionType, which takes precedence)

    Side effects: Mutates the module-scoped reviewClassOverlay Map
    Idempotent: yes
    """
    ...

def __test_clearReviewClassOverlay() -> void:
    """
    Clears all plugin-contributed action type registrations from the overlay Map. Exported exclusively for test isolation; production code should never call this.

    Postconditions:
      - reviewClassOverlay.size === 0
      - All plugin-registered action types are removed; only built-in ActionType mappings remain accessible

    Side effects: Clears the module-scoped reviewClassOverlay Map
    Idempotent: yes
    """
    ...

def defaultReviewClassFor(
    actionType: string,
) -> ReviewClass:
    """
    Returns the default review class for a given action type. Consults DEFAULT_REVIEW_CLASS for built-in ActionType values (structurally checked), then reviewClassOverlay for plugin-registered types, then falls back to UNKNOWN_ACTION_REVIEW_CLASS ('sensitive') for unrecognized action types.

    Postconditions:
      - Returns a valid ReviewClass ('routine' | 'standard' | 'sensitive' | 'restricted')
      - If actionType is a key in DEFAULT_REVIEW_CLASS, returns DEFAULT_REVIEW_CLASS[actionType]
      - Else if actionType is registered in reviewClassOverlay, returns the registered ReviewClass
      - Else returns UNKNOWN_ACTION_REVIEW_CLASS ('sensitive')

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ReviewClass', 'ActionType', 'registerActionTypeReviewClass', '__test_clearReviewClassOverlay', 'defaultReviewClassFor']
