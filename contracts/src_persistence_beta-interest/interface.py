# === Beta Interest Persistence (src_persistence_beta-interest) v1 ===
#  Dependencies: ./auth-pool.js
# Pre-tenant lead-capture persistence layer for beta interest submissions from the marketing site. Stores and manages lead data outside the tenant-scoped RLS regime, using the auth pool to bypass row-level security. Supports creation, tracking of ingested messages, and querying of beta interest records by disposition.

# Module invariants:
#   - All database access uses auth pool (BYPASSRLS) - table is NOT tenant-scoped
#   - COLUMNS constant defines the canonical field list for SELECT and RETURNING clauses
#   - Default limit for listBetaInterest is 100 records
#   - Optional fields (vertical, notes, source, ipAddress, userAgent) are coalesced to null when not provided

class BetaInterestDisposition(Enum):
    """Possible states for a beta interest lead"""
    pending = "pending"
    contacted = "contacted"
    onboarded = "onboarded"
    declined = "declined"

class BetaInterest:
    """Public interface for a beta interest record with camelCase field names"""
    id: string                               # required, Unique identifier for the beta interest record
    email: string                            # required, Submitter's email address
    businessName: string                     # required, Name of the submitter's business
    vertical: string | null                  # required, Industry vertical
    notes: string | null                     # required, Additional notes from the submitter
    source: string | null                    # required, Source of the submission (e.g., marketing page identifier)
    ipAddress: string | null                 # required, IP address of the submitter
    userAgent: string | null                 # required, User agent string from the submission
    disposition: BetaInterestDisposition     # required, Current state of the lead
    ingestedMessageId: string | null         # required, ID of the synthesized inbound message in founder's tenant
    createdAt: Date                          # required, Timestamp when the record was created
    contactedAt: Date | null                 # required, Timestamp when the lead was contacted

class Row:
    """Internal database row representation with snake_case field names"""
    id: string                               # required
    email: string                            # required
    business_name: string                    # required
    vertical: string | null                  # required
    notes: string | null                     # required
    source: string | null                    # required
    ip_address: string | null                # required
    user_agent: string | null                # required
    disposition: BetaInterestDisposition     # required
    ingested_message_id: string | null       # required
    created_at: Date                         # required
    contacted_at: Date | null                # required

class AppendBetaInterestArgs:
    """Arguments for creating a new beta interest record"""
    email: string                            # required, Submitter's email address
    businessName: string                     # required, Name of the submitter's business
    vertical: string | null = None           # optional, Industry vertical
    notes: string | null = None              # optional, Additional notes from the submitter
    source: string | null = None             # optional, Source of the submission
    ipAddress: string | null = None          # optional, IP address of the submitter
    userAgent: string | null = None          # optional, User agent string from the submission

class ListBetaInterestArgs:
    """Arguments for querying beta interest records"""
    disposition: BetaInterestDisposition = None # optional, Filter by disposition state
    limit: number = None                     # optional, Maximum number of records to return (default: 100)

def rowToInterest(
    row: Row,
) -> BetaInterest:
    """
    Transforms a database Row (snake_case) into a BetaInterest object (camelCase)

    Postconditions:
      - Returns BetaInterest with all fields mapped from Row
      - All snake_case field names are converted to camelCase

    Side effects: none
    Idempotent: yes
    """
    ...

async def appendBetaInterest(
    args: AppendBetaInterestArgs,
) -> Promise<BetaInterest>:
    """
    Inserts a new beta-interest row into the database and returns the persisted record with generated id for downstream actions (e.g., synthesizing inbound email in founder's tenant)

    Preconditions:
      - args.email must be provided
      - args.businessName must be provided

    Postconditions:
      - New row inserted into beta_interest table
      - Returned BetaInterest contains database-generated id, createdAt, and default disposition
      - Optional fields are coalesced to null if not provided

    Errors:
      - NoRowReturned (Error): Database INSERT does not return a row
          message: appendBetaInterest: no row returned
      - DatabaseError (DatabaseError): Database query fails (connection error, constraint violation, etc.)

    Side effects: Writes to beta_interest database table via auth pool (BYPASSRLS)
    Idempotent: no
    """
    ...

async def setIngestedMessage(
    id: string,
    messageId: string,
) -> Promise<void>:
    """
    Records the synthesized inbound message id on the beta-interest row for audit correlation between the lead and the founder's queue item

    Postconditions:
      - ingested_message_id field is updated to messageId for the row matching id

    Errors:
      - DatabaseError (DatabaseError): Database query fails (connection error, etc.)

    Side effects: Updates beta_interest table row via auth pool (BYPASSRLS)
    Idempotent: yes
    """
    ...

async def listBetaInterest(
    args: ListBetaInterestArgs,
) -> Promise<readonly BetaInterest[]>:
    """
    Retrieves beta interest records ordered by creation date descending, with optional filtering by disposition and configurable limit (default 100)

    Postconditions:
      - Returns array of BetaInterest records in descending created_at order
      - If args.disposition is provided, only records matching that disposition are returned
      - Number of records limited to args.limit (default 100)

    Errors:
      - DatabaseError (DatabaseError): Database query fails (connection error, etc.)

    Side effects: Reads from beta_interest database table via auth pool (BYPASSRLS)
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['BetaInterestDisposition', 'BetaInterest', 'Row', 'AppendBetaInterestArgs', 'ListBetaInterestArgs', 'rowToInterest', 'appendBetaInterest', 'Error', 'DatabaseError', 'setIngestedMessage', 'listBetaInterest']
