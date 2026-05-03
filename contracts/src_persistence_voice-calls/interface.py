# === Voice Call Lifecycle Persistence (src_persistence_voice-calls) v1 ===
#  Dependencies: ../domain/types, ./conversations, ./messages, ./tenant-context
# Manages persistence for voice call lifecycle events from Telnyx webhooks. Handles three-stage asynchronous state assembly: (1) call.initiated creates the row with customer/conversation linkage, (2) call.recording.saved attaches recording metadata, (3) call.transcription links the message_id. Provides idempotent operations for webhook retry safety.

# Module invariants:
#   - SELECT_COLS constant defines the canonical column list for all queries
#   - All database operations are scoped to a tenant via withTenant context
#   - Unique constraint enforced on (tenant_id, external_call_id)
#   - Timestamp fields (answered_at, recording_saved_at, transcribed_at) use COALESCE pattern to preserve existing values on retry
#   - rowToVoiceCall performs consistent type casting: TenantId, ConversationId, MessageId from strings, CustomerId via toCustomerId converter

class VoiceCall:
    """Domain model representing a voice call across its full lifecycle"""
    tenantId: TenantId                       # required, Owning tenant
    externalCallId: string                   # required, Telnyx call identifier
    externalVendor: string                   # required, Vendor providing the call (e.g., 'telnyx')
    callControlId: string                    # required, Telnyx call control ID
    customerId: CustomerId                   # required, Customer who initiated or received the call
    conversationId: ConversationId           # required, Conversation this call belongs to
    fromNumber: string                       # required, Calling phone number
    toNumber: string                         # required, Destination phone number
    answeredAt: Date | null                  # required, Timestamp when call was answered
    recordingSavedAt: Date | null            # required, Timestamp when recording was saved
    transcribedAt: Date | null               # required, Timestamp when transcription completed
    recordingObjectKey: string | null        # required, Object storage key for recording
    recordingFormat: string | null           # required, Recording format (e.g., 'mp3', 'wav')
    recordingDurationSeconds: number | null  # required, Recording duration in seconds
    messageId: MessageId | null              # required, Linked message ID after transcription
    initiatedAt: Date                        # required, Timestamp when call was initiated
    updatedAt: Date                          # required, Last update timestamp

class Row:
    """Database row structure for voice_calls table with snake_case column names"""
    tenant_id: string                        # required
    external_call_id: string                 # required
    external_vendor: string                  # required
    call_control_id: string                  # required
    customer_id: string                      # required
    conversation_id: string                  # required
    from_number: string                      # required
    to_number: string                        # required
    answered_at: Date | null                 # required
    recording_saved_at: Date | null          # required
    transcribed_at: Date | null              # required
    recording_object_key: string | null      # required
    recording_format: string | null          # required
    recording_duration_seconds: number | null # required
    message_id: string | null                # required
    initiated_at: Date                       # required
    updated_at: Date                         # required

class RecordCallInitiatedArgs:
    """Arguments for recording a newly initiated call"""
    externalCallId: string                   # required
    externalVendor: string                   # required
    callControlId: string                    # required
    customerId: CustomerId                   # required
    conversationId: ConversationId           # required
    fromNumber: string                       # required
    toNumber: string                         # required

class AttachRecordingArgs:
    """Arguments for attaching recording metadata to a call"""
    externalCallId: string                   # required
    recordingObjectKey: string               # required
    recordingFormat: string                  # required
    recordingDurationSeconds: number         # required

RecordCallInitiatedResult = { kind: 'created'; row: VoiceCall } | { kind: 'duplicate'; row: VoiceCall }

def rowToVoiceCall(
    row: Row,
) -> VoiceCall:
    """
    Transforms a database Row (snake_case) into a VoiceCall domain object (camelCase). Performs type casting and conditional null handling for messageId.

    Preconditions:
      - row must be a valid Row with all required fields

    Postconditions:
      - Returns VoiceCall with tenantId cast from string to TenantId
      - customerId is transformed via toCustomerId converter
      - conversationId is cast from string to ConversationId
      - messageId is null if row.message_id is falsy, otherwise cast to MessageId
      - All other fields are direct copies with camelCase naming

    Side effects: none
    Idempotent: yes
    """
    ...

async def findVoiceCall(
    tenantId: TenantId,
    externalCallId: string,
) -> Promise<VoiceCall | null>:
    """
    Retrieves a voice call by external call ID. Used by webhook handlers for idempotency checking. Returns null if not found.

    Postconditions:
      - Returns VoiceCall if a row exists with matching external_call_id
      - Returns null if no matching row found
      - Result is scoped to the given tenantId via withTenant

    Errors:
      - DatabaseError (Error): Database query fails

    Side effects: Executes SELECT query against voice_calls table
    Idempotent: yes
    """
    ...

async def recordCallInitiated(
    tenantId: TenantId,
    args: RecordCallInitiatedArgs,
) -> Promise<{ kind: 'created'; row: VoiceCall } | { kind: 'duplicate'; row: VoiceCall }>:
    """
    Records a newly initiated call. Idempotent: on conflict (duplicate external_call_id) does nothing and returns the existing row with kind='duplicate'. Sets answered_at=now() on insert because orchestrator answers immediately.

    Postconditions:
      - If insert succeeds, returns { kind: 'created', row: VoiceCall } with answered_at set to current timestamp
      - If conflict on (tenant_id, external_call_id), returns { kind: 'duplicate', row: VoiceCall } with existing row
      - Database row is created or already exists with composite key (tenant_id, external_call_id)

    Errors:
      - MissingRowAfterConflict (Error): ON CONFLICT triggered but subsequent SELECT returns no row
          message: recordCallInitiated: no row after ON CONFLICT
      - DatabaseError (Error): Database operation fails

    Side effects: INSERT INTO voice_calls with ON CONFLICT DO NOTHING, If conflict, executes SELECT to retrieve existing row
    Idempotent: yes
    """
    ...

async def attachRecording(
    tenantId: TenantId,
    args: AttachRecordingArgs,
) -> Promise<VoiceCall | null>:
    """
    Attaches recording metadata to an existing call. Idempotent: uses COALESCE to set recording_saved_at only if not already set. Returns null if call not found.

    Postconditions:
      - If matching call exists, sets recording_object_key, recording_format, recording_duration_seconds
      - recording_saved_at is set to now() only if previously null (via COALESCE)
      - Returns updated VoiceCall if row found, null otherwise

    Errors:
      - DatabaseError (Error): Database update fails

    Side effects: UPDATE voice_calls row matching external_call_id
    Idempotent: yes
    """
    ...

async def attachTranscriptionMessage(
    tenantId: TenantId,
    externalCallId: string,
    messageId: MessageId,
) -> Promise<VoiceCall | null>:
    """
    Links a message ID to a voice call after transcription is complete. Idempotent: uses COALESCE to set transcribed_at only if not already set. Returns null if call not found.

    Postconditions:
      - If matching call exists, sets message_id and transcribed_at (if previously null)
      - transcribed_at is set to now() only if previously null (via COALESCE)
      - Returns updated VoiceCall if row found, null otherwise

    Errors:
      - DatabaseError (Error): Database update fails

    Side effects: UPDATE voice_calls row matching external_call_id
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['VoiceCall', 'Row', 'RecordCallInitiatedArgs', 'AttachRecordingArgs', 'RecordCallInitiatedResult', 'rowToVoiceCall', 'findVoiceCall', 'Error', 'recordCallInitiated', 'attachRecording', 'attachTranscriptionMessage']
