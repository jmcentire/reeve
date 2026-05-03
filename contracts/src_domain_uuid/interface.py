# === UUID Domain Validator (src_domain_uuid) v1 ===
# UUID-shape validation module for trust boundaries (URL params, webhook path segments, etc.). Validates string format to prevent invalid input from reaching Postgres and causing server errors (500) instead of appropriate client errors (404).

# Module invariants:
#   - UUID_RE pattern enforces canonical UUID string format: 8-4-4-4-12 hexadecimal groups separated by hyphens
#   - Validation is case-insensitive (accepts both uppercase and lowercase hex digits)
#   - Function is pure and has no side effects

UUID_RE = primitive  # Regular expression constant for UUID format validation: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i (case-insensitive hexadecimal pattern)

def isUuid(
    value: unknown,
) -> boolean:
    """
    Type guard that validates whether a value is a string matching UUID format (8-4-4-4-12 hexadecimal pattern). Used at trust boundaries to reject malformed UUIDs before they reach database queries.

    Postconditions:
      - Returns true if and only if value is a string matching the pattern /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      - Returns false for all non-string values
      - Returns false for strings that do not match UUID format

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['isUuid']
