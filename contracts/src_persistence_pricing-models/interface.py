# === Pricing Model Persistence (src_persistence_pricing-models) v1 ===
#  Dependencies: ../domain/pricing, ../domain/types, ./actions, ./tenant-context
# Bitemporal persistence layer for pricing models. Manages versioned pricing model records with valid_from/valid_until windows. When an operator approves or edits a pricing proposal action, the active version is closed (valid_until set) and a new version is inserted. Maintains a partial unique constraint on (tenant_id, currency) WHERE valid_until IS NULL to ensure one active model per currency per tenant. Provides an immutable audit chain linking pricing model versions to the source action that created them.

# Module invariants:
#   - Partial unique constraint on (tenant_id, currency) WHERE valid_until IS NULL ensures at most one active pricing model per currency per tenant
#   - Closed versions are immutable once valid_until is set
#   - Every pricing model version has a bitemporal window [valid_from, valid_until) where valid_until = NULL means currently active
#   - source_action_id links each version to the action that created it for audit trail
#   - Currency codes are validated as 3 uppercase letters (ISO 4217 format)
#   - Default currency is USD when not specified

class PricingModelId:
    """Branded string type for pricing model identifiers"""
    pass

class PricingModelVersion:
    """A versioned pricing model with bitemporal validity window"""
    id: PricingModelId                       # required, Unique identifier for this version
    tenantId: TenantId                       # required, Tenant owning this pricing model
    currency: string                         # required, ISO 4217 currency code (e.g. USD)
    entries: readonly PricingEntry[]         # required, Array of pricing entries defining the model
    notes: string | null                     # required, Optional notes about this pricing model
    sourceActionId: ActionId | null          # required, ID of the action that created this version
    validFrom: Date                          # required, When this version became active
    validUntil: Date | null                  # required, When this version was superseded (null = currently active)
    createdAt: Date                          # required, Timestamp when record was created

class Row:
    """Database row shape for pricing_models table (snake_case)"""
    id: string                               # required
    tenant_id: string                        # required
    currency: string                         # required
    entries: readonly PricingEntry[]         # required
    notes: string | null                     # required
    source_action_id: string | null          # required
    valid_from: Date                         # required
    valid_until: Date | null                 # required
    created_at: Date                         # required

class ExtractedProposal:
    """Validated pricing proposal extracted from an action payload"""
    currency: string                         # required, 3-letter uppercase currency code
    entries: readonly PricingEntry[]         # required, Pricing entries from the proposal
    notes: string | null                     # required, Optional proposal notes

ActivationResult = { kind: 'activated', version: PricingModelVersion } | { kind: 'noop', reason: string }

def pricingModelId(
    s: string,
) -> PricingModelId:
    """
    Casts a string to a branded PricingModelId type

    Postconditions:
      - Returns the input string cast to PricingModelId

    Side effects: none
    Idempotent: no
    """
    ...

def rowToVersion(
    row: Row,
) -> PricingModelVersion:
    """
    Converts a database Row (snake_case) to a PricingModelVersion (camelCase) domain object

    Postconditions:
      - Returns PricingModelVersion with camelCase field names
      - sourceActionId is null if row.source_action_id is null or empty

    Side effects: none
    Idempotent: no
    """
    ...

async def getCurrentPricingModel(
    tenantId: TenantId,
    currency: string = USD,
) -> Promise<PricingModelVersion | null>:
    """
    Retrieves the currently active pricing model version for a tenant and currency. Active versions have valid_until = NULL.

    Postconditions:
      - Returns the active pricing model where valid_until IS NULL
      - Returns null if no active model exists for the currency

    Side effects: Reads from pricing_models table via withTenant context
    Idempotent: no
    """
    ...

async def listPricingModelVersions(
    tenantId: TenantId,
    currency: string = USD,
) -> Promise<readonly PricingModelVersion[]>:
    """
    Lists all pricing model versions for a tenant and currency, ordered by valid_from descending (newest first)

    Postconditions:
      - Returns all versions (active and closed) for the currency
      - Results are ordered by valid_from DESC (newest first)

    Side effects: Reads from pricing_models table via withTenant context
    Idempotent: no
    """
    ...

async def activatePricingModelFromAction(
    tenantId: TenantId,
    actionId: ActionId,
) -> Promise<ActivationResult>:
    """
    Activates a pricing model from an approved/edited propose_pricing_model action. Closes the current active version (sets valid_until) and inserts a new version. Idempotent: returns noop if action is not found, wrong type, wrong disposition, already activated, or has invalid payload.

    Postconditions:
      - If activated: closes existing active version (valid_until = now()) and inserts new version with source_action_id = actionId
      - If noop: no database changes occur
      - Idempotent: multiple calls with same actionId return noop after first activation

    Errors:
      - insert_returned_no_row (Error): INSERT statement does not return a row
          message: insert pricing_model returned no row

    Side effects: Reads action from database via getActionById, Reads current pricing model via getCurrentPricingModel, Updates pricing_models table (sets valid_until on active version), Inserts new pricing_models row
    Idempotent: yes
    """
    ...

def extractProposal(
    action: Action,
) -> ExtractedProposal | null:
    """
    Extracts and validates a pricing proposal from an action payload or payloadFinal. Returns null if payload is missing, malformed, or has invalid currency format (not 3 uppercase letters).

    Postconditions:
      - Returns ExtractedProposal if payload contains valid currency (3 uppercase letters), entries array, and optional notes
      - Returns null if payload is missing, not an object, currency is invalid, or entries is not an array

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PricingModelId', 'PricingModelVersion', 'Row', 'ExtractedProposal', 'ActivationResult', 'pricingModelId', 'rowToVersion', 'getCurrentPricingModel', 'listPricingModelVersions', 'activatePricingModelFromAction', 'Error', 'extractProposal']
