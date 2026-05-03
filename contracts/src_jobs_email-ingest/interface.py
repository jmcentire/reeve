# === Email Ingestion Pipeline (src_jobs_email-ingest) v1 ===
#  Dependencies: ../adapters/email/inbound-interface.js, ../domain/types.js, ../observability/logger.js, ../persistence/conversations.js, ../persistence/customer-emails.js, ../persistence/messages.js, ../persistence/tenant-polling-state.js
# Email ingestion pipeline that fetches inbound emails from a vendor (currently Gmail) and persists them as customer, conversation, and message rows. Provides deduplication safety under concurrent runs. Scoped per tenant with dependency-injected fetcher and token refresh. This module handles the business logic of processing messages, not the mechanics of fetching them.

# Module invariants:
#   - VENDOR_TO_CHANNEL constant is always 'gmail_inbound'
#   - fetched count always equals inserted + duplicates
#   - Customer and conversation find-or-create operations are idempotent
#   - Message deduplication relies on unique database index on (externalId, externalVendor)
#   - Polling state is always updated after fetch attempt (success or failure)
#   - Messages are processed sequentially in the order returned by fetcher

class IngestEmailResult:
    """Result of an email ingestion run, containing counts and cursor state"""
    fetched: number                          # required, Total number of messages fetched from vendor
    inserted: number                         # required, Number of new messages successfully inserted
    duplicates: number                       # required, Number of messages skipped as duplicates
    customersCreated: number                 # required, Number of new customer records created
    conversationsCreated: number             # required, Number of new conversation records created
    nextCursor: string                       # required, Cursor for the next fetch operation
    hasMore: boolean                         # required, Whether more messages are available from vendor

class IngestEmailArgs:
    """Arguments for the ingestEmail function"""
    tenantId: TenantId                       # required, Identifier for the tenant scope
    fetcher: InboundEmailFetcher             # required, Dependency-injected email fetcher implementation
    limit: number = None                     # optional, Optional limit on number of messages to fetch

class IngestOneOutcome:
    """Result of ingesting a single email message"""
    duplicate: boolean                       # required, Whether the message was a duplicate
    customerCreated: boolean                 # required, Whether a new customer record was created
    conversationCreated: boolean             # required, Whether a new conversation record was created

async def ingestEmail(
    args: IngestEmailArgs,
) -> Promise<IngestEmailResult>:
    """
    Main entry point for email ingestion. Fetches emails from vendor via injected fetcher, processes each message (creating customers/conversations/messages as needed), handles deduplication, and records polling state. Returns detailed statistics about the ingestion run.

    Preconditions:
      - args.tenantId must be valid
      - args.fetcher must implement InboundEmailFetcher interface with vendor and fetch method

    Postconditions:
      - Polling state is updated on both success (recordPollingSuccess) and failure (recordPollingFailure)
      - All fetched messages are processed sequentially
      - fetched count equals result.messages.length
      - inserted + duplicates equals fetched count
      - Returns cursor and hasMore flag from vendor response

    Errors:
      - FetchError (Error): When fetcher.fetch() throws an error
          behavior: Records polling failure and re-throws the error

    Side effects: Reads polling state from database via getPollingState, Writes polling failure record on fetch error via recordPollingFailure, Writes polling success record after processing via recordPollingSuccess, May create customer records via findOrCreateCustomerByEmail, May create conversation records via createConversation, May insert message records via insertInboundEmail, Logs debug messages for duplicate emails via logger.debug
    Idempotent: no
    """
    ...

async def ingestOne(
    tenantId: TenantId,
    vendor: string,
    msg: InboundEmailMessage,
) -> Promise<IngestOneOutcome>:
    """
    Processes a single inbound email message. Finds or creates customer by from-address, finds or creates conversation by external thread ID, and inserts the message. Relies on unique database index for deduplication. Returns outcome indicating whether records were created or duplicated.

    Preconditions:
      - tenantId must be valid
      - vendor must be non-empty string
      - msg.from must be parseable RFC5322 address
      - msg.fromAddress must be valid email
      - msg.externalThreadId must be non-empty
      - msg.externalId must be unique per vendor

    Postconditions:
      - Customer record exists for msg.fromAddress after execution
      - Conversation record exists for (vendor, externalThreadId) after execution
      - If duplicate=false, message was inserted
      - If duplicate=true, message was not inserted but customer/conversation may have been created
      - Customer and conversation creation flags reflect actual creation, not find

    Side effects: Parses display name from msg.from via parseDisplayName, May create customer via findOrCreateCustomerByEmail, May create conversation via findOrCreateConversationByThread, Attempts to insert message via insertInboundEmail, Logs debug message if duplicate detected
    Idempotent: yes
    """
    ...

async def findOrCreateConversationByThread(
    tenantId: TenantId,
    customerId: Customer['id'],
    vendor: string,
    externalThreadId: string,
) -> Promise<{conversation: Conversation, conversationCreated: boolean}>:
    """
    Finds an existing conversation by (vendor, externalThreadId) or creates a new one linked to the customer. Returns the conversation and a flag indicating whether it was newly created.

    Preconditions:
      - tenantId must be valid
      - customerId must reference existing customer
      - vendor must be non-empty
      - externalThreadId must be non-empty

    Postconditions:
      - Returns existing conversation if found
      - Returns newly created conversation if not found
      - conversationCreated is true only when new conversation was created
      - Returned conversation belongs to specified tenant and customer

    Side effects: Queries database via findConversationByExternalThread, May create conversation via createConversation
    Idempotent: yes
    """
    ...

def parseDisplayName(
    rfc5322: string,
) -> string | null:
    """
    Extracts display name from RFC5322-formatted email address string. Returns null if no display name is present. Handles quoted and unquoted display names.

    Postconditions:
      - Returns trimmed display name if match found
      - Returns null if no display name pattern matches
      - Handles both quoted and unquoted display names
      - Removes surrounding quotes if present

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['IngestEmailResult', 'IngestEmailArgs', 'IngestOneOutcome', 'ingestEmail', 'Error', 'ingestOne', 'findOrCreateConversationByThread', 'parseDisplayName']
