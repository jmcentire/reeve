# === Tenant Provisioning (src_jobs_provision-tenant) v1 ===
#  Dependencies: ../domain/types, ../observability/logger, ../signet/interface
# Provisions Telnyx telephony resources (messaging profile, call control application, phone number) for a new tenant and stores the resulting phone number in the signet vault. Orchestrates idempotent setup: checks vault for existing sender_number, creates/reuses Telnyx resources by name, searches and orders a US phone number, assigns it to the profile and application, and writes the number to the vault.

# Module invariants:
#   - VENDOR constant = 'telnyx' (identifies Telnyx as the telephony provider in vault)
#   - SENDER_NUMBER_KEY constant = 'sender_number' (vault key for tenant phone number)
#   - DEFAULT_API_BASE constant = 'https://api.telnyx.com' (default Telnyx API endpoint)
#   - Profile/application names follow deterministic format 'reeve-{first8CharsOfTenantId}' for idempotent lookups
#   - Messaging profiles created with smart_encoding=true and daily_spend_limit=$5
#   - Call control applications created with anchorsite_override='Latency', channel_limit=5, shaken_stir_enabled=true
#   - Webhook URLs normalized to remove trailing slashes before path construction
#   - Phone number search filters for both 'voice' and 'sms' features on US numbers

class ProvisionTenantArgs:
    """Arguments for provisioning a tenant's Telnyx phone number and associated resources"""
    tenantId: TenantId                       # required, The tenant to provision telephony resources for
    baseUrl: string                          # required, Public base URL of the reeve app (e.g., https://app.reeve.tools) used to form webhook URLs
    areaCode: string = None                  # optional, Optional US area code (NPA) to bias phone number search (e.g., '415'). If unset, Telnyx picks any available US number
    client: TelnyxProvisioningClient         # required, Telnyx provisioning client for creating resources and ordering numbers
    signet: SignetClient                     # required, Signet vault client for reading/writing tenant credentials

class ProvisionTenantResult:
    """Result of tenant provisioning operation"""
    phoneNumber: string                      # required, Provisioned phone number in E.164 format
    messagingProfileId: string               # required, Telnyx messaging profile ID (empty string if alreadyProvisioned=true)
    callControlAppId: string                 # required, Telnyx call control application ID (empty string if alreadyProvisioned=true)
    phoneNumberId: string                    # required, Telnyx phone number resource ID (empty string if alreadyProvisioned=true)
    alreadyProvisioned: boolean              # required, True if tenant already had a sender_number in vault; false if new resources were provisioned

class TelnyxProvisioningClient:
    """Interface for Telnyx provisioning operations. Production uses REST API; tests substitute fakes."""
    findOrCreateMessagingProfile: function   # required, Finds existing or creates new messaging profile by name
    findOrCreateCallControlApplication: function # required, Finds existing or creates new call control application by name
    searchAvailableNumber: function          # required, Searches for an available US phone number, optionally by area code
    orderNumber: function                    # required, Orders a phone number from Telnyx inventory
    assignNumber: function                   # required, Assigns a phone number to messaging profile and call control application

class RestTelnyxProvisioningClientConfig:
    """Configuration for the REST-based Telnyx provisioning client"""
    apiKey: string                           # required, Telnyx API key for authorization
    fetchImpl: function = None               # optional, Optional fetch implementation for dependency injection (defaults to global fetch)
    apiBase: string = None                   # optional, Optional Telnyx API base URL (defaults to https://api.telnyx.com)

class RestTelnyxProvisioningClient:
    """Fetch-based REST implementation of TelnyxProvisioningClient. Maps each interface method to Telnyx API endpoints with find-or-create semantics."""
    config: RestTelnyxProvisioningClientConfig # required, Client configuration containing API key and optional overrides
    apiBase: string                          # required, Resolved Telnyx API base URL
    fetchImpl: function                      # required, Resolved fetch implementation

TenantId = primitive  # Tenant identifier type (imported from domain/types)

class SignetClient:
    """Vault client interface for tenant credentials (imported from signet/interface)"""
    pass

async def provisionTenantNumber(
    args: ProvisionTenantArgs,
) -> Promise<ProvisionTenantResult>:
    """
    Provisions a Telnyx phone number and associated resources (messaging profile, call control application) for a tenant. Idempotent: if the tenant already has a sender_number in the vault, returns early with alreadyProvisioned=true. Otherwise, creates/reuses Telnyx resources by name, searches and orders a US phone number, assigns it to the resources, and writes the number to the vault.

    Preconditions:
      - args.tenantId must be a valid TenantId
      - args.baseUrl must be a valid URL string
      - args.client must be a TelnyxProvisioningClient implementation
      - args.signet must be a SignetClient implementation

    Postconditions:
      - If tenant already has sender_number in vault: returns existing phone number with alreadyProvisioned=true and empty resource IDs
      - If provisioning new tenant: creates/reuses messaging profile and call control application by name, orders phone number, assigns number to resources, writes number to vault, and returns all resource IDs with alreadyProvisioned=false
      - Webhook URLs are formed as {baseUrl}/webhooks/telnyx/{tenantId}/sms and /voice with trailing slashes removed from baseUrl
      - Profile and application names use deterministic format 'reeve-{first8CharsOfTenantId}'
      - Logs info-level messages on both early-exit and successful provisioning paths

    Errors:
      - NoAvailableNumbers (Error): client.searchAvailableNumber returns null (no available numbers matching area code or country)
          message: provisionTenantNumber: no available numbers found (areaCode={areaCode ?? 'any'})
      - SignetReadFailure (Error): signet.get throws an error
          source: signet.get
      - SignetWriteFailure (Error): signet.put throws an error
          source: signet.put
      - TelnyxClientError (Error): Any TelnyxProvisioningClient method throws (API errors, network failures, etc.)
          source: TelnyxProvisioningClient

    Side effects: Reads from signet vault (tenantId, 'telnyx', 'sender_number'), Writes to signet vault (tenantId, 'telnyx', 'sender_number', phoneNumber) if provisioning new tenant, Creates or reuses Telnyx messaging profile via client, Creates or reuses Telnyx call control application via client, Orders phone number from Telnyx via client, Assigns phone number to messaging profile and call control application via client, Logs to observability logger
    Idempotent: yes
    """
    ...

def profileLabel(
    tenantId: TenantId,
) -> string:
    """
    Generates a deterministic name for Telnyx messaging profile and call control application based on tenant ID. Truncates to first 8 characters to fit Telnyx name limits and ensure stable lookups across runs.

    Preconditions:
      - tenantId can be coerced to string

    Postconditions:
      - Returns string in format 'reeve-{first8CharsOfStringifiedTenantId}'
      - Result is deterministic for same tenantId input
      - Result length is at most 14 characters (6 prefix + 8 tenant chars)

    Side effects: none
    Idempotent: no
    """
    ...

def trimTrailingSlash(
    url: string,
) -> string:
    """
    Removes trailing slash from a URL string if present. Used to normalize baseUrl before forming webhook paths.

    Postconditions:
      - If url ends with '/', returns url without the trailing slash
      - If url does not end with '/', returns url unchanged

    Side effects: none
    Idempotent: no
    """
    ...

def RestTelnyxProvisioningClient.constructor(
    config: RestTelnyxProvisioningClientConfig,
) -> RestTelnyxProvisioningClient:
    """
    Constructs a REST-based Telnyx provisioning client with API key, optional fetch implementation, and optional API base URL.

    Preconditions:
      - config.apiKey must be a non-empty string

    Postconditions:
      - Sets this.apiBase to config.apiBase or DEFAULT_API_BASE ('https://api.telnyx.com')
      - Sets this.fetchImpl to config.fetchImpl or global fetch
      - Stores config in this.config

    Side effects: none
    Idempotent: no
    """
    ...

async def RestTelnyxProvisioningClient.findOrCreateMessagingProfile(
    args: object,
) -> Promise<string>:
    """
    Finds an existing Telnyx messaging profile by name or creates a new one with webhook URL and defaults (smart_encoding=true, daily_spend_limit=$5).

    Preconditions:
      - args.name is a non-empty string
      - args.webhookUrl is a valid URL string

    Postconditions:
      - If profile with matching name exists: returns its ID without creating
      - If no matching profile: creates new profile with name, webhook_url, enabled=true, smart_encoding=true, daily_spend_limit_enabled=true, daily_spend_limit='5', and returns new ID

    Errors:
      - TelnyxApiError (Error): Telnyx API returns non-2xx status
          message: telnyx {method} {path}: HTTP {status} — {errorText}
      - NetworkError (Error): fetch call fails (network timeout, DNS, etc.)

    Side effects: Queries Telnyx API GET /v2/messaging_profiles?filter[name]={name}, May create Telnyx messaging profile via POST /v2/messaging_profiles if not found
    Idempotent: no
    """
    ...

async def RestTelnyxProvisioningClient.findOrCreateCallControlApplication(
    args: object,
) -> Promise<string>:
    """
    Finds an existing Telnyx call control application by name (searched via application_name field) or creates a new one with webhook URL and defaults (anchorsite_override='Latency', inbound.channel_limit=5, inbound.shaken_stir_enabled=true).

    Preconditions:
      - args.name is a non-empty string
      - args.webhookUrl is a valid URL string

    Postconditions:
      - If application with matching name exists: returns its ID without creating
      - If no matching application: creates new application with application_name, webhook_event_url, active=true, anchorsite_override='Latency', inbound={channel_limit:5, shaken_stir_enabled:true}, and returns new ID

    Errors:
      - TelnyxApiError (Error): Telnyx API returns non-2xx status
          message: telnyx {method} {path}: HTTP {status} — {errorText}
      - NetworkError (Error): fetch call fails

    Side effects: Queries Telnyx API GET /v2/call_control_applications?filter[application_name]={name}, May create Telnyx call control application via POST /v2/call_control_applications if not found
    Idempotent: no
    """
    ...

async def RestTelnyxProvisioningClient.searchAvailableNumber(
    args: object,
) -> Promise<string | null>:
    """
    Searches Telnyx inventory for an available US phone number with voice and SMS features, optionally filtered by area code. Returns first match or null if none found.

    Preconditions:
      - args.countryCode must be 'US'
      - args.areaCode is string or null

    Postconditions:
      - Queries Telnyx with filter[country_code]=US, filter[features][]=voice, filter[features][]=sms, optional filter[national_destination_code]={areaCode}, filter[limit]=1
      - Returns first phone_number from response data array in E.164 format, or null if data array is empty

    Errors:
      - TelnyxApiError (Error): Telnyx API returns non-2xx status
          message: telnyx {method} {path}: HTTP {status} — {errorText}
      - NetworkError (Error): fetch call fails

    Side effects: Queries Telnyx API GET /v2/available_phone_numbers with filters
    Idempotent: no
    """
    ...

async def RestTelnyxProvisioningClient.orderNumber(
    args: object,
) -> Promise<{phoneNumberId: string}>:
    """
    Orders a phone number from Telnyx inventory. Returns the phone number resource ID.

    Preconditions:
      - args.phoneNumber is a valid phone number string

    Postconditions:
      - POSTs to /v2/number_orders with phone_numbers=[{phone_number: args.phoneNumber}]
      - Extracts first phone_numbers[0].id from response and returns as phoneNumberId
      - Throws if response data.phone_numbers array is empty or first element has no id

    Errors:
      - NoPhoneNumberIdReturned (Error): Telnyx response data.phone_numbers is empty or first element has no id
          message: telnyx: number order returned no phone_number id
      - TelnyxApiError (Error): Telnyx API returns non-2xx status
          message: telnyx {method} {path}: HTTP {status} — {errorText}
      - NetworkError (Error): fetch call fails

    Side effects: Creates Telnyx number order via POST /v2/number_orders
    Idempotent: no
    """
    ...

async def RestTelnyxProvisioningClient.assignNumber(
    args: object,
) -> Promise<void>:
    """
    Assigns a phone number to a messaging profile (for SMS) and call control application (for voice) by updating the phone number resource in Telnyx.

    Preconditions:
      - args.phoneNumberId is a valid Telnyx phone number resource ID
      - args.messagingProfileId is a valid Telnyx messaging profile ID
      - args.callControlAppId is a valid Telnyx call control application ID

    Postconditions:
      - PATCHes /v2/phone_numbers/{phoneNumberId} with messaging_profile_id and connection_id (call control app)
      - Phone number is assigned to both messaging profile and call control application

    Errors:
      - TelnyxApiError (Error): Telnyx API returns non-2xx status
          message: telnyx {method} {path}: HTTP {status} — {errorText}
      - NetworkError (Error): fetch call fails

    Side effects: Updates Telnyx phone number resource via PATCH /v2/phone_numbers/{id}
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ProvisionTenantArgs', 'ProvisionTenantResult', 'TelnyxProvisioningClient', 'RestTelnyxProvisioningClientConfig', 'RestTelnyxProvisioningClient', 'SignetClient', 'provisionTenantNumber', 'Error', 'profileLabel', 'trimTrailingSlash']
