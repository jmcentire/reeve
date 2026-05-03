# === Plugin Manifest Validator (src_plugins_manifest) v1 ===
#  Dependencies: ../domain/compliance.js, ../domain/role-catalog.js
# Validates and parses plugin manifest.json files that define the security boundary for Reeve plugins. The manifest declares all plugin capabilities (action types, policy rules, compliance components, egress hosts, scheduled work, UI surfaces). Validation enforces the shape, format, and security constraints for the plugin marketplace threat model. This module is the gatekeeper: anything not declared in a valid manifest is denied at runtime.

# Module invariants:
#   - Manifest is the security boundary: anything not declared is denied
#   - Validation is all-or-nothing: manifests with any errors are rejected
#   - The 'reeve.' prefix for plugin IDs is reserved for first-party plugins
#   - v0 marketplace accepts only first-party plugins; signature/author verification is present but unenforced
#   - Empty egress array means zero outbound calls (strictest security posture)
#   - Auto-promotion rules: payment-touching capability → T2; message-body access → T1
#   - reviewClass must be one of: routine, standard, sensitive, restricted
#   - Handler references follow format: 'handler#functionName'
#   - Version must follow semver-ish pattern: X.Y.Z (at least three numbers separated by dots)
#   - Plugin ID must follow namespace.name pattern in snake_case with optional hyphens in name portion

class PluginTier(Enum):
    """Security tier classification per threat model. Auto-promotion rules: payment-touching → T2, message-body access → T1"""
    T0 = "T0"
    T1 = "T1"
    T2 = "T2"

EgressHosts = list[string]
# Egress allowlist. Plugins can only call hosts listed here; runtime fetch wrapper refuses anything else. Empty array = zero outbound calls (strictest posture)

class ManifestAuthor:
    """Author identity. v0: free-form, no verification. v1+: verifiedId tied to developer-platform identity; loader rejects T2 manifests without verifiedId"""
    name: string                             # required, Author name
    email: string = None                     # optional, Author email (optional)
    verifiedId: string = None                # optional, Verified developer identity (v1+)

class ManifestActionTypeContribution:
    """Action type the plugin proposes. Loader registers with registerActionTypeReviewClass + registerActionHandler"""
    type: string                             # required, Action type identifier
    reviewClass: CatalogReviewClass          # required, Review classification: routine|standard|sensitive|restricted
    handler: string                          # required, Handler module reference, format: 'handler#functionName'

class ManifestPolicyRuleContribution:
    """Tenant-policy rule key the plugin implements. Loader registers with registerPolicyRule"""
    key: string                              # required, Policy rule key
    handler: string                          # required, Handler module reference

class ManifestScheduledWork:
    """Scheduled-work declaration. Loader registers cron callback with pg-boss scheduler; out-of-budget runs are killed"""
    name: string                             # required, Scheduled work name
    cron: string                             # required, Cron expression in pg-boss form
    maxDurationSeconds: number               # required, custom(> 0), Max duration; runs exceeding this are killed
    handler: string                          # required, Handler module reference

class ManifestContributions:
    """What the plugin contributes to running registries: action types, policy rules, compliance components, projections"""
    actionTypes: ManifestActionTypeContribution[] = None # optional, Action types denied at proposal time if not listed
    policyRules: ManifestPolicyRuleContribution[] = None # optional, Policy rule keys the plugin implements
    complianceComponents: ComplianceComponentSpec[] = None # optional, Compliance components contributed
    projections: string[] = None             # optional, Read-only projections the plugin queries; runtime refuses unlisted projections

class PluginManifest:
    """Complete validated plugin manifest. Security boundary: anything not declared is denied"""
    id: string                               # required, regex(^[a-z][a-z0-9_]*\.[a-z][a-z0-9_-]*$), Globally unique plugin id, format: namespace.name in snake_case, 'reeve.' prefix reserved
    name: string                             # required, Plugin display name
    description: string                      # required, Plugin description
    version: string                          # required, regex(^\d+\.\d+\.\d+), Semver version X.Y.Z
    tier: PluginTier                         # required, Security tier: T0, T1, or T2
    author: ManifestAuthor                   # required, Author identity
    contributions: ManifestContributions     # required, Registry contributions
    egress: EgressHosts                      # required, Allowed outbound hosts
    scheduledWork: ManifestScheduledWork[] = None # optional, Scheduled cron jobs
    ui: string[] = None                      # optional, UI surfaces (dashboard tiles, operator pages)
    retentionDays: number = None             # optional, Per-plugin retention policy for plugin-keyspace data

class ManifestValidationError:
    """Validation errors collected during validateManifest. A manifest with any errors is rejected; loader does not load partially-valid manifests"""
    issues: string[]                         # required, List of validation issue messages
    name: string                             # required, Error name, always 'ManifestValidationError'
    message: string                          # required, Formatted error message with all issues

def validateManifest(
    raw: unknown,
) -> PluginManifest:
    """
    Parses a JSON-derived unknown value into a validated PluginManifest or throws ManifestValidationError. Pure (no I/O); loader handles file reading. Validates shape rigorously because manifest is the security boundary.

    Preconditions:
      - raw is parsed JSON (not a raw string)

    Postconditions:
      - Returns PluginManifest with all required fields non-null and validated
      - id matches regex ^[a-z][a-z0-9_]*\.[a-z][a-z0-9_-]*$
      - version matches regex ^\d+\.\d+\.\d+
      - tier is one of T0, T1, T2
      - All contributions arrays contain only valid entries
      - All optional fields only present if they have valid values

    Errors:
      - NotAnObject (ManifestValidationError): raw is not a record (object)
          issues: ["manifest must be an object"]
      - InvalidId (ManifestValidationError): id does not match namespace.name pattern in snake_case
          issues: ["id '...' must be 'namespace.name' in snake_case"]
      - InvalidVersion (ManifestValidationError): version does not match semver pattern X.Y.Z
          issues: ["version '...' must be semver-ish (X.Y.Z)"]
      - InvalidTier (ManifestValidationError): tier is not T0, T1, or T2
          issues: ["tier '...' must be T0, T1, or T2"]
      - MissingRequiredField (ManifestValidationError): Any required field (id, name, description, version, tier, author.name) is missing or not a non-empty string
          issues: ["<field> must be a non-empty string"]
      - InvalidAuthor (ManifestValidationError): author is not an object or author.name is missing/invalid
          issues: ["author must be an object with at least 'name'"]
      - ValidationIssuesAccumulated (ManifestValidationError): Any validation issue collected during parsing
          issues: ["array of all validation failures"]

    Side effects: none
    Idempotent: no
    """
    ...

def parseContributions(
    raw: unknown,
    issues: string[],
) -> ManifestContributions:
    """
    Parses and validates the contributions section of a manifest, extracting actionTypes, policyRules, complianceComponents, and projections

    Postconditions:
      - Returns empty object {} if raw is undefined
      - All actionTypes have valid type, reviewClass (routine|standard|sensitive|restricted), and handler
      - All policyRules have valid key and handler
      - All complianceComponents are records with string id field
      - Projections is array of non-empty strings
      - Issues array is mutated with any validation errors found

    Side effects: Mutates issues array by appending validation error messages
    Idempotent: no
    """
    ...

def parseEgress(
    raw: unknown,
    issues: string[],
) -> EgressHosts:
    """
    Parses and validates the egress hosts allowlist

    Postconditions:
      - Returns empty array [] if raw is undefined
      - Returns array of non-empty strings
      - Issues array is mutated with any validation errors found

    Side effects: Mutates issues array if validation fails
    Idempotent: no
    """
    ...

def parseScheduledWork(
    raw: unknown,
    issues: string[],
) -> ManifestScheduledWork[]:
    """
    Parses and validates the scheduledWork array, extracting cron jobs with name, cron expression, max duration, and handler

    Postconditions:
      - Returns empty array [] if raw is undefined
      - All returned items have non-null name, cron, handler strings
      - All maxDurationSeconds values are positive finite numbers
      - Issues array is mutated with any validation errors found

    Side effects: Mutates issues array if validation fails
    Idempotent: no
    """
    ...

def parseStringArray(
    raw: unknown,
    path: string,
    issues: string[],
) -> string[]:
    """
    Parses and validates an array of non-empty strings with a given path for error reporting

    Postconditions:
      - Returns empty array [] if raw is undefined
      - All returned strings are non-empty
      - Issues array is mutated with validation errors for non-string or empty entries

    Side effects: Mutates issues array if validation fails
    Idempotent: no
    """
    ...

def isRecord(
    value: unknown,
) -> boolean:
    """
    Type guard checking if a value is a non-null object (not array)

    Postconditions:
      - Returns true if value is object type, non-null, and not an array
      - Returns false otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def getString(
    obj: Record<string, unknown>,
    key: string,
    issues: string[],
    path: string = key,
) -> string | null:
    """
    Extracts a required non-empty string from an object, adding validation error if missing or invalid

    Postconditions:
      - Returns string value if obj[key] is a non-empty string
      - Returns null and appends issue if obj[key] is not a non-empty string
      - Issues array is mutated with error message if validation fails

    Side effects: Mutates issues array if field is missing or invalid
    Idempotent: no
    """
    ...

def optionalString(
    obj: Record<string, unknown>,
    key: string,
) -> string | null:
    """
    Extracts an optional non-empty string from an object, returning null if missing or invalid (no validation error)

    Postconditions:
      - Returns string value if obj[key] is a non-empty string
      - Returns null if obj[key] is missing, not a string, or empty string

    Side effects: none
    Idempotent: no
    """
    ...

def optionalNumber(
    obj: Record<string, unknown>,
    key: string,
) -> number | null:
    """
    Extracts an optional finite number from an object, returning null if missing or invalid (no validation error)

    Postconditions:
      - Returns number value if obj[key] is a finite number (Number.isFinite)
      - Returns null if obj[key] is missing, not a number, or not finite (NaN, Infinity)

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PluginTier', 'EgressHosts', 'ManifestAuthor', 'ManifestActionTypeContribution', 'ManifestPolicyRuleContribution', 'ManifestScheduledWork', 'ManifestContributions', 'PluginManifest', 'ManifestValidationError', 'validateManifest', 'parseContributions', 'parseEgress', 'parseScheduledWork', 'parseStringArray', 'isRecord', 'getString', 'optionalString', 'optionalNumber']
