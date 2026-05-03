# === Draft Inbound Messages Job (src_jobs_draft-inbound) v1 ===
#  Dependencies: ../agents/orchestrator, ../agents/runtime, ../observability/logger, ../persistence/messages
# Job cycle that picks up inbound messages (email, SMS, voice) that have not yet been drafted (action_id IS NULL), runs the orchestrator on each to generate draft actions via LLM, and links the resulting action back to the message. On failure, messages remain undrafted and reappear in the next cycle.

# Module invariants:
#   - Default message limit is 50 when args.limit is not provided
#   - Messages without body are always skipped and never drafted
#   - Orchestration errors never halt the job; all messages are processed
#   - Channel routing: 'sms' → orchestrateInboundSms, 'voice' → orchestrateInboundVoice, else → orchestrateInboundEmail
#   - Error messages are captured as err.message if err instanceof Error, otherwise String(err)

class DraftPendingMessagesArgs:
    """Input arguments for the draftPendingMessages function"""
    transport: AgentTransport                # required, Transport layer for agent orchestration (LLM calls)
    limit: int = None                        # optional, Maximum number of messages to process in this cycle; defaults to 50

class DraftPendingMessagesResult:
    """Result summary from processing a batch of pending messages"""
    considered: int                          # required, Total number of messages retrieved from the database
    drafted: int                             # required, Number of messages successfully drafted via orchestrator
    skipped: int                             # required, Number of messages skipped because they have no body
    errors: list[ErrorEntry]                 # required, List of messages that failed orchestration with error details

class ErrorEntry:
    """A single error entry for a message that failed orchestration"""
    messageId: MessageId                     # required, ID of the message that failed
    error: str                               # required, Error message from the exception

MessageId = primitive  # Identifier for a message; imported from persistence.messages

class AgentTransport:
    """Transport interface for agent runtime; imported from agents.runtime"""
    pass

async def draftPendingMessages(
    args: DraftPendingMessagesArgs,
) -> DraftPendingMessagesResult:
    """
    Main job cycle function: retrieves inbound messages without drafts, routes each message by channel (email/SMS/voice) to the appropriate orchestrator, tracks success/skip/error outcomes, and returns a summary. Errors are logged but do not halt processing; failed messages remain undrafted for retry in the next cycle.

    Preconditions:
      - args.transport must be a valid AgentTransport instance
      - Database connection must be available for listInboundMessagesNeedingDraft

    Postconditions:
      - result.considered == len(messages retrieved from database)
      - result.drafted + result.skipped + len(result.errors) == result.considered
      - All messages with msg.body are either drafted (action created and linked) or appear in errors list
      - All messages without msg.body are counted in skipped

    Errors:
      - orchestration_error (Exception): orchestrateInbound{Email|Sms|Voice} raises an exception
          messageId: ID of the message that failed
          error: Exception message or string representation

    Side effects: Queries database via listInboundMessagesNeedingDraft(limit ?? 50), Calls orchestrateInboundSms, orchestrateInboundVoice, or orchestrateInboundEmail (which create actions and link them to messages), Logs warnings via logger.warn for each orchestration failure
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['DraftPendingMessagesArgs', 'DraftPendingMessagesResult', 'ErrorEntry', 'AgentTransport', 'draftPendingMessages']
