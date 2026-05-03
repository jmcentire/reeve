# === Morning Summary Job Cycle (src_jobs_morning-summary) v1 ===
#  Dependencies: ../adapters/email/interface, ../agents/summarizer, ../domain/types, ../observability/local-time, ../observability/logger, ../persistence/morning-summaries, ../persistence/operator-chat, ../persistence/operators, ../persistence/tenants
# Scheduled job that runs every 15 minutes to send daily morning summaries to operators. For each active tenant, checks if local time >= 6:00 AM and no summary sent yet today, then builds summary from recent messages/customers, appends to chat, sends email, and records audit trail. Idempotent per (tenant, local_date).

# Module invariants:
#   - SEND_HOUR_LOCAL = 6 (summaries fire at or after 6:00 AM local time)
#   - NEW_MESSAGES_LOOKBACK_MS = 86400000 (24 hours in milliseconds)
#   - ACTIVE_CUSTOMERS_LOOKBACK_MS = 604800000 (7 days in milliseconds)
#   - Idempotency: (tenant_id, local_date) is unique in morning-summaries table via PK
#   - Chat turn is canonical record; email is notification (email failure does not block summary recording)
#   - First active operator in list is selected as recipient
#   - Job designed to run every 15 minutes; fires once per tenant in 06:00-06:14 window on fresh day

class RunMorningSummaryArgs:
    """Arguments for the morning summary cycle job"""
    emailSender: EmailSender                 # required, Email delivery adapter implementing send interface
    senderAddress: string                    # required, From address for summary emails
    now: Date = None                         # optional, Override current timestamp for testing. Defaults to new Date() if not provided

class RunMorningSummaryResult:
    """Result statistics from a morning summary cycle run"""
    considered: number                       # required, Total number of active tenants evaluated
    sent: number                             # required, Count of summaries successfully sent
    skippedNotDue: number                    # required, Count skipped because local time < 6:00 AM or no active operator
    skippedAlreadySent: number               # required, Count skipped because summary already sent today
    errors: Array<ErrorEntry>                # required, List of tenant-level failures during cycle

class ErrorEntry:
    """Single tenant error record"""
    tenantId: TenantId                       # required, Tenant that encountered an error
    error: string                            # required, Error message or stringified error

class SendForTenantArgs:
    """Internal arguments for single-tenant summary send"""
    tenantId: TenantId                       # required
    tenantName: string                       # required
    timezone: string                         # required, IANA timezone identifier
    localDate: string                        # required, ISO local date string (YYYY-MM-DD)
    now: Date                                # required
    emailSender: EmailSender                 # required
    senderAddress: string                    # required

class SendForTenantReturn(Enum):
    """Return value indicating send outcome"""
    sent = "sent"
    no_operator = "no_operator"

async def runMorningSummaryCycle(
    args: RunMorningSummaryArgs,
) -> Promise<RunMorningSummaryResult>:
    """
    Main entry point for the morning summary job. Iterates all active tenants, checks timing and idempotency guards, and sends summaries where due. Tolerates individual tenant failures and collects them in errors array.

    Preconditions:
      - args.emailSender must implement send(to, from, subject, text)
      - args.senderAddress must be a valid email address

    Postconditions:
      - result.considered equals the count of active tenants
      - result.sent + result.skippedNotDue + result.skippedAlreadySent + result.errors.length <= result.considered
      - For each tenant with local hour >= 6 and no prior summary for local_date, either sent=1 or error recorded
      - Summaries recorded in persistence (morning-summaries table) for all successful sends
      - Chat turns appended for all successful sends

    Errors:
      - tenant_cycle_error (caught): sendForTenant throws exception for a specific tenant
          behavior: Error logged and added to errors array; cycle continues for remaining tenants

    Side effects: Reads all active tenants from persistence, Reads existing morning summary records per tenant, Writes chat turns to operator-chat table, Writes morning summary audit records, Sends emails via emailSender adapter, Logs warnings for failed tenant cycles and email delivery failures
    Idempotent: yes
    """
    ...

async def sendForTenant(
    args: SendForTenantArgs,
) -> Promise<'sent' | 'no_operator'>:
    """
    Sends morning summary for a single tenant. Fetches first active operator, builds summary from last 24h messages and 7d active customers, appends chat turn, sends email (best-effort), and records audit. Email failure is tolerated; chat turn is canonical.

    Preconditions:
      - args.tenantId must exist and be active
      - args.timezone must be valid IANA timezone
      - args.localDate must be ISO date string (YYYY-MM-DD)
      - args.emailSender must implement send interface

    Postconditions:
      - If no active operators for tenant, returns 'no_operator' and no side effects occur
      - If operators exist, chat turn is always appended regardless of email success
      - Morning summary record is always created (with sentToEmail=null if email fails)
      - Returns 'sent' if summary processing completes (even if email failed)

    Errors:
      - no_active_operator (handled_return): listActiveOperatorsForTenant returns empty array
          return_value: no_operator
      - email_delivery_failure (caught): emailSender.send throws exception
          behavior: Logged as warning; sentToEmail set to null; summary still recorded; function returns 'sent'
      - buildMorningSummary_failure (propagated): AI summarizer throws exception
          behavior: Exception propagates to caller (runMorningSummaryCycle), recorded in errors array
      - appendChatTurn_failure (propagated): Database write for chat turn fails
          behavior: Exception propagates to caller, recorded in errors array
      - recordMorningSummary_failure (propagated): Database write for audit record fails
          behavior: Exception propagates to caller, recorded in errors array

    Side effects: Reads active operators for tenant, Builds summary via AI agent (reads messages from last 24h, active customers from last 7d), Appends chat turn with role=system, payload.kind=morning_summary, Attempts email send (may fail silently), Records morning summary audit row with bodyText, sentToEmail, chatTurnId, metrics, Logs info when no operator; logs warn on email failure
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['RunMorningSummaryArgs', 'RunMorningSummaryResult', 'ErrorEntry', 'SendForTenantArgs', 'SendForTenantReturn', 'runMorningSummaryCycle', 'caught', 'sendForTenant', 'handled_return', 'propagated']
