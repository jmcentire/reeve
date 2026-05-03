# === Signet Credential Vault Interface (src_signet_interface) v1 ===
#  Dependencies: ../domain/types.js
# TypeScript interface definitions for the Signet capability/credential vault system. Provides a multi-tenant credential storage abstraction with encrypted at-rest storage (AES-256-GCM). Credentials are keyed by (vendor, credential_key) tuples within each tenant's isolated vault. The interface is implementation-agnostic, supporting both in-DB stub (v0) and out-of-process Signet (v0.1+) backends.

# Module invariants:
#   - Credentials are scoped per-tenant; no cross-tenant access is possible
#   - Credentials are uniquely identified by the composite key (tenantId, vendor, credentialKey)
#   - All stored credentials are encrypted at rest using AES-256-GCM
#   - Plaintext credential values are only available inside the application process
#   - Encryption keys are derived from server-side secrets (env-derived in v0, HSM/KMS in production)
#   - The interface is implementation-agnostic (supports in-DB stub and out-of-process implementations)

class VaultCredential:
    """A credential stored in the vault. All fields are readonly. The value field contains plaintext only inside the application process; underlying storage is encrypted at rest."""
    tenantId: TenantId                       # required, The tenant that owns this credential
    vendor: string                           # required, Vendor identifier (e.g. 'stripe', 'google', 'plivo')
    credentialKey: string                    # required, Key within vendor namespace (e.g. 'connected_account_id', 'oauth_access_token')
    value: string                            # required, Plaintext credential value, only available inside the process
    expiresAt: Date | null                   # required, Optional expiration timestamp for the credential

class PutCredentialArgs:
    """Arguments for storing a credential in the vault. All fields except expiresAt are required."""
    tenantId: TenantId                       # required, The tenant that will own this credential
    vendor: string                           # required, Vendor identifier
    credentialKey: string                    # required, Key within vendor namespace
    value: string                            # required, Plaintext credential value to store (will be encrypted at rest)
    expiresAt: Date | null = None            # optional, Optional expiration timestamp

class SignetClient:
    """Interface for interacting with the Signet credential vault. Provides CRUD operations for tenant-scoped credentials."""
    put: (args: PutCredentialArgs) => Promise<void> # required, Store or update a credential
    get: (tenantId: TenantId, vendor: string, credentialKey: string) => Promise<VaultCredential | null> # required, Retrieve a credential, returns null if not found
    delete: (tenantId: TenantId, vendor: string, credentialKey: string) => Promise<void> # required, Remove a credential from the vault
    list: (tenantId: TenantId, vendor?: string) => Promise<readonly VaultCredential[]> # required, List all credentials for a tenant, optionally filtered by vendor

TenantId = primitive  # Tenant identifier type imported from domain types

async def put(
    args: PutCredentialArgs,
) -> Promise<void>:
    """
    Stores or updates a credential in the vault for the specified tenant. The credential is encrypted at rest using AES-256-GCM with a server-side derived key. If a credential with the same (tenantId, vendor, credentialKey) already exists, it is overwritten.

    Preconditions:
      - args.tenantId must be a valid TenantId
      - args.vendor must be a non-empty string
      - args.credentialKey must be a non-empty string
      - args.value must be a string (can be empty)

    Postconditions:
      - Credential is stored encrypted at rest
      - Subsequent get() with same (tenantId, vendor, credentialKey) returns the stored value
      - If expiresAt is provided, the credential will be marked with that expiration

    Side effects: Writes encrypted credential to storage backend, May overwrite existing credential with same key
    Idempotent: yes
    """
    ...

async def get(
    tenantId: TenantId,
    vendor: string,
    credentialKey: string,
) -> Promise<VaultCredential | null>:
    """
    Retrieves a credential from the vault by its composite key (tenantId, vendor, credentialKey). Returns the decrypted plaintext value if found, or null if the credential does not exist. The plaintext value is only available inside the application process.

    Preconditions:
      - tenantId must be a valid TenantId
      - vendor must be a non-empty string
      - credentialKey must be a non-empty string

    Postconditions:
      - If credential exists, returns VaultCredential with decrypted plaintext value
      - If credential does not exist, returns null
      - Returned value field contains plaintext (decrypted) credential

    Side effects: Reads from encrypted storage backend, Decrypts credential in-process
    Idempotent: yes
    """
    ...

async def delete(
    tenantId: TenantId,
    vendor: string,
    credentialKey: string,
) -> Promise<void>:
    """
    Removes a credential from the vault identified by (tenantId, vendor, credentialKey). Idempotent operation - succeeds even if the credential does not exist.

    Preconditions:
      - tenantId must be a valid TenantId
      - vendor must be a non-empty string
      - credentialKey must be a non-empty string

    Postconditions:
      - Credential with matching (tenantId, vendor, credentialKey) is removed from storage
      - Subsequent get() with same parameters returns null
      - Operation succeeds even if credential did not exist

    Side effects: Removes credential from storage backend
    Idempotent: yes
    """
    ...

async def list(
    tenantId: TenantId,
    vendor: string = None,
) -> Promise<readonly VaultCredential[]>:
    """
    Lists all credentials for a given tenant, optionally filtered by vendor. Returns an array of VaultCredential objects with decrypted plaintext values. The array is readonly.

    Preconditions:
      - tenantId must be a valid TenantId
      - If vendor is provided, it must be a non-empty string

    Postconditions:
      - Returns all credentials for the tenant (or filtered by vendor if specified)
      - Each credential contains decrypted plaintext value
      - Returns empty array if no credentials match
      - Returned array is readonly

    Side effects: Reads from encrypted storage backend, Decrypts multiple credentials in-process
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['VaultCredential', 'PutCredentialArgs', 'SignetClient', 'put', 'get', 'delete']
