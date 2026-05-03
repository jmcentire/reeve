# === Memory Telephony Adapter (src_adapters_telephony_memory) v1 ===
#  Dependencies: ../../domain/types.js, ./interface.js
# In-memory telephony adapter for tests. Captures every send so a test can inspect what would have hit the wire. parseInboundSms and parseInboundVoice are thin passthroughs with no signature verification for tests that exercise downstream consumers without re-testing the production verification path.

# Module invariants:
#   - vendor field always equals 'memory'
#   - externalId format is always 'mem-{counter}' where counter is a positive integer
#   - nextId is always >= 1
#   - sends array only grows (except during reset)
#   - answerCalls array only grows (except during reset)
#   - fromNumber is immutable after construction

class RecordedSend:
    """Immutable record of a sent SMS message for test inspection"""
    tenantId: TenantId                       # required, Tenant that sent the message
    to: string                               # required, Recipient phone number
    body: string                             # required, SMS message body
    externalId: string                       # required, Generated external ID in format 'mem-{counter}'
    fromNumber: string                       # required, Sender phone number
    sentAt: Date                             # required, Timestamp when message was recorded

class MemoryTelephony:
    """In-memory implementation of Telephony interface for testing. Implements Telephony interface with vendor='memory'."""
    vendor: string                           # required, Always 'memory'
    sends: RecordedSend[]                    # required, Array of all sent SMS messages for test inspection
    answerCalls: AnswerWithVoicemailArgs[]   # required, Array of all voicemail answer calls for test inspection
    fromNumber: string                       # required, Configured sender phone number, defaults to '+15550000000'

def MemoryTelephony.constructor(
    fromNumber: string = +15550000000,
) -> MemoryTelephony:
    """
    Initializes the in-memory telephony adapter with an optional from number

    Postconditions:
      - vendor is set to 'memory'
      - sends array is initialized empty
      - answerCalls array is initialized empty
      - nextId is initialized to 1
      - fromNumber is set to the provided value or default '+15550000000'

    Side effects: Creates new instance with mutable state arrays
    Idempotent: no
    """
    ...

async def MemoryTelephony.sendSms(
    args: SendSmsArgs,
) -> Promise<SendSmsResult>:
    """
    Records an SMS send and returns a generated external ID. Appends the send to the sends array for test inspection.

    Postconditions:
      - A new RecordedSend is appended to sends array
      - nextId is incremented by 1
      - externalId is in format 'mem-{counter}' where counter is the pre-increment nextId value
      - sentAt is set to current Date at time of call
      - Returns SendSmsResult with externalId and fromNumber

    Side effects: Appends to sends array, Increments nextId counter, Creates new Date object
    Idempotent: no
    """
    ...

async def MemoryTelephony.parseInboundSms(
    req: InboundSmsRequest,
) -> Promise<ParseInboundSmsResult>:
    """
    Parses an inbound SMS request body as JSON. No signature verification. Returns malformed if JSON is invalid or required fields (externalId, fromNumber, toNumber) are missing.

    Postconditions:
      - Returns {kind: 'malformed'} if JSON parsing fails
      - Returns {kind: 'malformed'} if parsed value is not an object
      - Returns {kind: 'malformed'} if externalId, fromNumber, or toNumber are missing
      - Returns {kind: 'message', message: InboundSmsMessage} if all required fields present
      - message.body defaults to empty string if not provided
      - message.receivedAt is parsed from received_at field or defaults to new Date()
      - message.raw defaults to empty object if not provided

    Errors:
      - json_parse_error (ParseInboundSmsResult with kind='malformed'): req.body is not valid JSON
      - invalid_structure (ParseInboundSmsResult with kind='malformed'): parsed JSON is not an object
      - missing_required_fields (ParseInboundSmsResult with kind='malformed'): externalId, fromNumber, or toNumber are missing

    Side effects: none
    Idempotent: no
    """
    ...

async def MemoryTelephony.parseInboundVoice(
    req: InboundSmsRequest,
) -> Promise<ParseInboundVoiceResult>:
    """
    Parses an inbound voice event request body as JSON. No signature verification. Returns malformed if JSON is invalid or kind field is not one of 'call_initiated', 'recording_saved', or 'transcription_saved'.

    Postconditions:
      - Returns {kind: 'malformed'} if JSON parsing fails
      - Returns {kind: 'malformed'} if parsed value is not an object
      - Returns {kind: 'malformed'} if obj.kind is not 'call_initiated', 'recording_saved', or 'transcription_saved'
      - Returns {kind: 'event', event: InboundVoiceEvent} if kind matches one of the three valid types

    Errors:
      - json_parse_error (ParseInboundVoiceResult with kind='malformed'): req.body is not valid JSON
      - invalid_structure (ParseInboundVoiceResult with kind='malformed'): parsed JSON is not an object
      - invalid_kind (ParseInboundVoiceResult with kind='malformed'): obj.kind is not 'call_initiated', 'recording_saved', or 'transcription_saved'

    Side effects: none
    Idempotent: no
    """
    ...

async def MemoryTelephony.answerWithVoicemail(
    args: AnswerWithVoicemailArgs,
) -> Promise<void>:
    """
    Records a voicemail answer call by appending args to answerCalls array. Does not perform any actual telephony operations.

    Postconditions:
      - args is appended to answerCalls array

    Side effects: Appends to answerCalls array
    Idempotent: no
    """
    ...

def MemoryTelephony.reset() -> void:
    """
    Clears all recorded sends and answer calls, resets the message counter to 1. Used between tests.

    Postconditions:
      - sends array length is 0
      - answerCalls array length is 0
      - nextId is reset to 1

    Side effects: Clears sends array, Clears answerCalls array, Resets nextId counter
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['RecordedSend', 'MemoryTelephony', "ParseInboundSmsResult with kind='malformed'", "ParseInboundVoiceResult with kind='malformed'"]
