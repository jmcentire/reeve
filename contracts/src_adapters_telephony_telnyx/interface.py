# === Telnyx Telephony Adapter (src_adapters_telephony_telnyx) v1 ===
#  Dependencies: node:crypto, ../../domain/types.js, ../../signet/interface.js, ./interface.js
# Telnyx telephony adapter implementing the Telephony interface for SMS and voice communication. Handles outbound SMS via POST /v2/messages, inbound webhook verification using Ed25519 signatures, and voicemail recording via call control API. Uses per-tenant sender numbers from signet vault and platform-level API key. Primary v0 vendor with fetch-injectable testability for SMS and voice operations.

# Module invariants:
#   - VENDOR constant is 'telnyx'
#   - SENDER_NUMBER_KEY constant is 'sender_number'
#   - DEFAULT_API_BASE is 'https://api.telnyx.com'
#   - SIGNATURE_TOLERANCE_MS is 300000 (5 minutes)
#   - Webhook signature verification requires both telnyx-signature-ed25519 and telnyx-timestamp headers
#   - Signed payload format is '{timestamp}|{raw_body}'
#   - Ed25519 public key verification uses createPublicKey and cryptoVerify from node:crypto
#   - Null publicSigningKeyPem always rejects webhook requests
#   - All HTTP calls use Bearer authentication with config.apiKey
#   - Sender numbers are stored per-tenant in signet vault at (tenantId, 'telnyx', 'sender_number')
#   - API key is platform-level (single Messaging Profile for all v0 tenants)
#   - answerWithVoicemail defaults maxLengthSeconds to 120
#   - Voice greeting uses female voice, en-US language
#   - Recording format is mp3, single channel
#   - Recording includes automatic transcription (transcription: true, transcription_language: 'en')
#   - Only message.received SMS events are processed; other SMS events return unsupported_event
#   - Voice events processed: call.initiated, call.recording.saved, call.transcription
#   - Recording URL prefers mp3 over wav from recording_urls object
#   - callId fallback: call_session_id ?? call_leg_id
#   - receivedAt defaults to new Date() if received_at is missing
#   - message.body defaults to empty string if text is missing

class TelnyxAdapterConfig:
    """Configuration for TelnyxAdapter including API key, signing key, and optional test dependencies"""
    apiKey: string                           # required, Platform-level API key for Telnyx messaging profile
    publicSigningKeyPem: string | null       # required, PEM-encoded Ed25519 public key for webhook signature verification. Null rejects all webhooks.
    signet: SignetClient                     # required, Vault client for retrieving per-tenant sender numbers
    fetchImpl: typeof fetch = None           # optional, Replaceable fetch implementation for testing
    apiBase: string = None                   # optional, Telnyx API base URL, defaults to https://api.telnyx.com
    nowMs: () => number = None               # optional, Replaceable current timestamp function for testing

class TelnyxSendResponse:
    """Response shape from Telnyx /v2/messages endpoint"""
    data: { id?: string } = None             # optional, Data object containing message ID

class TelnyxAdapter:
    """Telnyx telephony adapter implementing Telephony interface"""
    vendor: string                           # required, Vendor identifier, always 'telnyx'
    config: TelnyxAdapterConfig              # required, Adapter configuration
    apiBase: string                          # required, Resolved API base URL
    fetchImpl: typeof fetch                  # required, Resolved fetch implementation
    nowMs: () => number                      # required, Resolved timestamp function

def TelnyxAdapter.constructor(
    config: TelnyxAdapterConfig,
) -> TelnyxAdapter:
    """
    Constructs a TelnyxAdapter instance, resolving optional config fields to defaults

    Postconditions:
      - apiBase is set to config.apiBase or DEFAULT_API_BASE ('https://api.telnyx.com')
      - fetchImpl is set to config.fetchImpl or global fetch
      - nowMs is set to config.nowMs or () => Date.now()
      - vendor is set to 'telnyx'

    Side effects: Stores configuration in instance fields
    Idempotent: no
    """
    ...

async def TelnyxAdapter.sendSms(
    args: SendSmsArgs,
) -> Promise<SendSmsResult>:
    """
    Sends an SMS message via Telnyx /v2/messages API. Retrieves sender number from signet vault and posts message to Telnyx.

    Preconditions:
      - args.tenantId must have a sender_number in signet vault
      - config.apiKey must be valid

    Postconditions:
      - Returns SendSmsResult with externalId from response.data.id and fromNumber
      - HTTP POST to {apiBase}/v2/messages with Bearer auth and JSON body

    Errors:
      - no_sender_number (Error): signet.get returns null for (tenantId, 'telnyx', 'sender_number')
          message: telnyx adapter: no sender_number in vault for tenant {tenantId} (provision the tenant's Telnyx number first)
      - http_error (Error): Telnyx API returns non-2xx status
          message: telnyx sendSms: HTTP {status} — {body}
      - missing_id (Error): Response JSON missing data.id field
          message: telnyx sendSms: response missing data.id

    Side effects: HTTP POST to Telnyx API, Reads from signet vault
    Idempotent: no
    """
    ...

async def TelnyxAdapter.parseInboundSms(
    req: InboundSmsRequest,
) -> Promise<ParseInboundSmsResult>:
    """
    Parses and verifies an inbound SMS webhook from Telnyx. Verifies Ed25519 signature and extracts message data.

    Preconditions:
      - config.publicSigningKeyPem must be non-null for successful verification
      - req.headers must contain telnyx-signature-ed25519 and telnyx-timestamp
      - Timestamp must be within SIGNATURE_TOLERANCE_MS (5 minutes)

    Postconditions:
      - Returns { kind: 'invalid_signature' } if signature verification fails
      - Returns { kind: 'malformed' } if JSON parsing or field extraction fails
      - Returns { kind: 'unsupported_event' } if event_type is not 'message.received'
      - Returns { kind: 'message', message } on successful parse with InboundSmsMessage

    Side effects: none
    Idempotent: no
    """
    ...

async def TelnyxAdapter.parseInboundVoice(
    req: InboundSmsRequest,
) -> Promise<ParseInboundVoiceResult>:
    """
    Parses and verifies an inbound voice webhook from Telnyx. Verifies Ed25519 signature and extracts voice event data.

    Preconditions:
      - config.publicSigningKeyPem must be non-null for successful verification
      - req.headers must contain telnyx-signature-ed25519 and telnyx-timestamp
      - Timestamp must be within SIGNATURE_TOLERANCE_MS (5 minutes)

    Postconditions:
      - Returns { kind: 'invalid_signature' } if signature verification fails
      - Returns { kind: 'malformed' } if JSON parsing or field extraction fails
      - Returns { kind: 'unsupported_event' } if event_type is not call.initiated, call.recording.saved, or call.transcription
      - Returns { kind: 'event', event } on successful parse with InboundVoiceEvent

    Side effects: none
    Idempotent: no
    """
    ...

async def TelnyxAdapter.answerWithVoicemail(
    args: AnswerWithVoicemailArgs,
) -> Promise<void>:
    """
    Answers an incoming call and sets up voicemail recording. Chains four call control actions: answer, speak greeting, start recording with transcription, and auto-hangup on completion.

    Preconditions:
      - args.callControlId must be a valid Telnyx call control ID

    Postconditions:
      - Call is answered
      - Greeting is spoken using TTS (female voice, en-US)
      - Recording is started (mp3, single channel, with transcription enabled)
      - maxLengthSeconds defaults to 120 if not provided
      - Telnyx handles auto-hangup on caller disconnect or max_length reached

    Errors:
      - call_control_error (Error): Any call control action (answer, speak, record_start) returns non-2xx
          message: telnyx call control {action}: HTTP {status} — {error}

    Side effects: HTTP POST to Telnyx call control API (3 calls: answer, speak, record_start)
    Idempotent: no
    """
    ...

async def TelnyxAdapter.callControl(
    callControlId: string,
    action: string,
    body: Record<string, unknown>,
) -> Promise<void>:
    """
    Private method to execute a Telnyx call control action. Posts to /v2/calls/{callControlId}/actions/{action}.

    Postconditions:
      - HTTP POST to {apiBase}/v2/calls/{callControlId}/actions/{action} with Bearer auth and JSON body

    Errors:
      - http_error (Error): Telnyx API returns non-2xx status
          message: telnyx call control {action}: HTTP {status} — {error}

    Side effects: HTTP POST to Telnyx call control API
    Idempotent: no
    """
    ...

def TelnyxAdapter.verifyAndParse(
    req: InboundSmsRequest,
) -> { kind: 'json'; parsed: unknown } | { kind: 'invalid_signature' } | { kind: 'malformed' }:
    """
    Private method to verify Ed25519 webhook signature and parse JSON body. Shared by parseInboundSms and parseInboundVoice.

    Preconditions:
      - config.publicSigningKeyPem must be non-null to pass verification
      - req.headers['telnyx-signature-ed25519'] must be present and base64-encoded
      - req.headers['telnyx-timestamp'] must be present and a valid number
      - Timestamp must be within SIGNATURE_TOLERANCE_MS (300000ms = 5 minutes)

    Postconditions:
      - Returns { kind: 'invalid_signature' } if publicSigningKeyPem is null
      - Returns { kind: 'invalid_signature' } if required headers are missing
      - Returns { kind: 'invalid_signature' } if timestamp is not finite or out of tolerance
      - Returns { kind: 'invalid_signature' } if Ed25519 verification fails or throws
      - Returns { kind: 'malformed' } if JSON.parse fails
      - Returns { kind: 'json', parsed } if all checks pass

    Side effects: none
    Idempotent: no
    """
    ...

async def TelnyxAdapter.senderNumberFor(
    tenantId: TenantId,
) -> Promise<string>:
    """
    Private method to retrieve per-tenant sender number from signet vault.

    Preconditions:
      - Tenant must have a sender_number credential in signet vault at (tenantId, 'telnyx', 'sender_number')

    Postconditions:
      - Returns the sender number string from vault

    Errors:
      - no_sender_number (Error): signet.get returns null or undefined
          message: telnyx adapter: no sender_number in vault for tenant {tenantId} (provision the tenant's Telnyx number first)

    Side effects: Reads from signet vault
    Idempotent: no
    """
    ...

def shapeInboundEvent(
    parsed: unknown,
) -> ParseInboundSmsResult:
    """
    Transforms parsed Telnyx webhook JSON into ParseInboundSmsResult. Extracts message.received events into InboundSmsMessage.

    Postconditions:
      - Returns { kind: 'malformed' } if parsed is not an object or missing required fields
      - Returns { kind: 'unsupported_event', event } if event_type is not 'message.received'
      - Returns { kind: 'malformed' } if payload is missing or required fields (id, from.phone_number, to[0].phone_number) are missing
      - Returns { kind: 'message', message } with InboundSmsMessage if all fields are present
      - message.receivedAt defaults to new Date() if received_at is missing
      - message.body defaults to empty string if text is missing
      - message.raw contains the original payload

    Side effects: none
    Idempotent: no
    """
    ...

def shapeInboundVoiceEvent(
    parsed: unknown,
) -> ParseInboundVoiceResult:
    """
    Transforms parsed Telnyx webhook JSON into ParseInboundVoiceResult. Handles call.initiated, call.recording.saved, and call.transcription events.

    Postconditions:
      - Returns { kind: 'malformed' } if parsed is not an object or missing required structure
      - Returns { kind: 'unsupported_event', event } if event_type is not call.initiated, call.recording.saved, or call.transcription
      - For call.initiated: returns { kind: 'event', event } with callId, callControlId, fromNumber, toNumber, initiatedAt
      - For call.recording.saved: returns { kind: 'event', event } with callId, recordingId, recordingUrl (mp3 preferred), format, durationSeconds (always 0 in this implementation)
      - For call.transcription: returns { kind: 'event', event } with callId, transcriptionId, transcript, language
      - Returns { kind: 'malformed' } if required fields for event type are missing
      - event.raw contains the original payload for all event types

    Side effects: none
    Idempotent: no
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Safely extracts a non-empty string from unknown value, returning null otherwise.

    Postconditions:
      - Returns the string if value is typeof string and length > 0
      - Returns null if value is not a string or is empty string

    Side effects: none
    Idempotent: no
    """
    ...

async def safeText(
    response: Response,
) -> Promise<string>:
    """
    Safely extracts text from Response, returning empty string if extraction fails.

    Postconditions:
      - Returns await response.text() if successful
      - Returns empty string if response.text() throws

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TelnyxAdapterConfig', 'TelnyxSendResponse', 'TelnyxAdapter', 'Error', 'shapeInboundEvent', 'shapeInboundVoiceEvent', 'readString', 'safeText']
