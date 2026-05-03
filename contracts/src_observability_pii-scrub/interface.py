# === PII Scrubber (src_observability_pii-scrub) v1 ===
#  Dependencies: ./pii-fields.js
# Recursive PII scrubber that redacts sensitive information from structured objects and strings before transmission to Sentry. Handles cycle detection for self-referential objects (Hono request contexts, pg error objects, Error.cause chains) and performs case-insensitive field name matching to catch PII in headers and other mixed-case keys. Also provides pattern-based string redaction for free-text fields containing emails and phone numbers.

# Module invariants:
#   - REDACTED constant is '[REDACTED]' - used as replacement sentinel for PII values
#   - CYCLE constant is '[CYCLE]' - used as replacement sentinel for circular references
#   - EMAIL_RE pattern is /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g - matches email addresses globally
#   - E164_RE pattern is /\+\d{7,15}\b/g - matches E.164 phone numbers globally
#   - Field name matching is always case-insensitive via key.toLowerCase()
#   - PII_FIELD_NAMES_SET must contain lowercase field names for matching to work correctly

unknown = null | boolean | number | string | object | array

class WeakSet<object>:
    """TypeScript WeakSet containing object references for cycle detection; automatically garbage collected when objects are no longer referenced elsewhere"""
    pass

def scrubObject(
    value: unknown,
    seen: WeakSet<object> = new WeakSet(),
) -> unknown:
    """
    Recursively scrubs PII from structured objects by redacting fields whose keys match PII_FIELD_NAMES_SET (case-insensitive). Protects against cycles using a WeakSet tracker, returning '[CYCLE]' sentinel for circular references. Preserves primitives and null unchanged, recursively processes arrays and object values.

    Preconditions:
      - PII_FIELD_NAMES_SET is populated with lowercase field names to redact

    Postconditions:
      - Returns original value if primitive or null
      - Returns '[CYCLE]' string if value has already been seen (cycle detected)
      - Returns array with each element recursively scrubbed if input is array
      - Returns new object with same keys but values redacted (to '[REDACTED]') if key.toLowerCase() is in PII_FIELD_NAMES_SET, otherwise values are recursively scrubbed
      - Mutates the seen WeakSet by adding processed objects

    Side effects: Mutates the 'seen' WeakSet parameter by adding objects as they are processed
    Idempotent: no
    """
    ...

def redactPiiInString(
    input: string,
) -> string:
    """
    Redacts PII patterns from free-text strings using regex replacement. Targets email addresses (RFC-loose pattern: word characters, dots, plus, hyphen before @, domain with TLD) and E.164 phone numbers (+ followed by 7-15 digits). Conservative patterns to avoid mangling non-PII error messages.

    Postconditions:
      - All email addresses matching pattern [\w.+-]+@[\w-]+(?:\.[\w-]+)+ are replaced with '[REDACTED]'
      - All E.164 phone numbers matching pattern \+\d{7,15}\b are replaced with '[REDACTED]'
      - Non-matching text is preserved unchanged
      - Returns new string; input is not mutated

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['unknown', 'WeakSet<object>', 'scrubObject', 'redactPiiInString']
