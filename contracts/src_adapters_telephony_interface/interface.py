# === Telephony Adapter Interface (src_adapters_telephony_interface) v1 ===
#  Dependencies: ../../domain/types
# Interface contract for telephony vendor adapters (Telnyx primary, Twilio fallback). Defines SMS sending/receiving with signature verification and voice event handling (voicemail flow). Implementations normalize vendor-specific webhook formats into consistent domain types. Sprint 3 part 3a surface for SMS; 3c adds voice events and voicemail call control.

# Module invariants:
#   - All phone numbers in E.164 format are caller's responsibility; adapter does not normalize
#   - Per-tenant sender_number is stored in signet vault under (vendor, 'sender_number') key
#   - Webhook signature verification is mandatory to prevent processing spoofed traffic
#   - Headers must be lowercased with multi-valued headers comma-separated before calling parse methods
#   - maxLengthSeconds defaults to 120 for voicemail recordings
#   - Vendor externalId round-trips to messages.external_id for delivery-status reconciliation
#   - Sprint 3a surface: SMS only; Sprint 3c adds voice/voicemail; Sprint 3e defers provisionNumber; Sprint 3f adds live conversation control

class SendSmsArgs:
    """Arguments for sending an outbound SMS from a tenant's reeve number to a customer."""
    tenantId: TenantId                       # required, Tenant identifier. Adapter retrieves sender_number from signet vault using (vendor, 'sender_number') key.
    to: string                               # required, E.164 destination phone number (e.g. '+15551234567'). Adapter does not normalize; caller is responsible. Production paths get this from customer records normalized at ingest time.
    body: string                             # required, Message text content.

class SendSmsResult:
    """Result of SMS send operation. Contains vendor message ID for delivery-status reconciliation."""
    externalId: string                       # required, Vendor's message ID (UUID for Telnyx, SMxx... for Twilio). Round-tripped to messages.external_id for delivery-status reconciliation.
    fromNumber: string                       # required, The sender number the message was actually dispatched from. Useful for audit when a tenant has multiple numbers; for v0 every tenant has one.

class InboundSmsRequest:
    """Raw inbound SMS webhook request from telephony vendor. Contains HTTP body and normalized headers for signature verification."""
    body: string                             # required, HTTP body — raw bytes or string. Implementations parse the vendor's specific JSON shape.
    headers: Record<string, string>          # required, Lowercased header map, with multi-valued headers folded comma-separated. Caller normalizes before calling so signature verification can find the headers it needs.

class InboundSmsMessage:
    """Normalized inbound SMS message. Vendor-agnostic representation after webhook parsing."""
    externalId: string                       # required, Vendor's message identifier.
    fromNumber: string                       # required, Sender (the customer). E.164 if the vendor delivers it that way.
    toNumber: string                         # required, Receiver (the tenant's reeve number).
    body: string                             # required, Message text content.
    receivedAt: Date                         # required, Timestamp when message was received.
    raw: Record<string, unknown>             # required, Vendor passthrough for round-tripping anything not modeled explicitly — encoding type, segment count, etc.

ParseInboundSmsResult = ParseInboundSmsMessage | ParseInboundSmsInvalidSignature | ParseInboundSmsUnsupportedEvent | ParseInboundSmsMalformed

class ParseInboundSmsMessage:
    """Successfully parsed inbound SMS message variant."""
    kind: string                             # required, Discriminator value 'message'.
    message: InboundSmsMessage               # required, Parsed and normalized SMS message.

class ParseInboundSmsInvalidSignature:
    """Signature verification failed variant. Indicates potential spoofed traffic."""
    kind: string                             # required, Discriminator value 'invalid_signature'.

class ParseInboundSmsUnsupportedEvent:
    """Vendor event type not supported variant."""
    kind: string                             # required, Discriminator value 'unsupported_event'.
    event: string                            # required, The unsupported event type identifier.

class ParseInboundSmsMalformed:
    """Malformed request payload variant."""
    kind: string                             # required, Discriminator value 'malformed'.

class InboundVoiceCallInitiated:
    """Voice event: customer dialed the tenant's number. Adapter should answer + play greeting + record + hangup (Sprint 3c)."""
    kind: string                             # required, Discriminator value 'call_initiated'.
    callId: string                           # required, Vendor call identifier.
    callControlId: string                    # required, Opaque handle for control API to answer/record/hangup.
    fromNumber: string                       # required, Caller phone number (customer).
    toNumber: string                         # required, Callee phone number (tenant's reeve number).
    initiatedAt: Date                        # required, Timestamp when call was initiated.
    raw: Record<string, unknown>             # required, Vendor passthrough for additional event metadata.

class InboundVoiceRecordingSaved:
    """Voice event: Telnyx finished writing a recording. Includes URL to fetch for upload to R2."""
    kind: string                             # required, Discriminator value 'recording_saved'.
    callId: string                           # required, Vendor call identifier.
    recordingId: string                      # required, Vendor recording identifier.
    recordingUrl: string                     # required, URL to download recording file.
    format: string                           # required, Audio format ('mp3' or 'wav').
    durationSeconds: number                  # required, Recording duration in seconds.
    raw: Record<string, unknown>             # required, Vendor passthrough for additional event metadata.

class InboundVoiceTranscriptionSaved:
    """Voice event: Telnyx finished transcribing. Includes transcript text and link to transcribed call."""
    kind: string                             # required, Discriminator value 'transcription_saved'.
    callId: string                           # required, Vendor call identifier.
    transcriptionId: string                  # required, Vendor transcription identifier.
    transcript: string                       # required, Transcribed text content.
    language: string | null                  # required, Detected language code or null if unknown.
    raw: Record<string, unknown>             # required, Vendor passthrough for additional event metadata.

InboundVoiceEvent = InboundVoiceCallInitiated | InboundVoiceRecordingSaved | InboundVoiceTranscriptionSaved

ParseInboundVoiceResult = ParseInboundVoiceEvent | ParseInboundVoiceInvalidSignature | ParseInboundVoiceUnsupportedEvent | ParseInboundVoiceMalformed

class ParseInboundVoiceEvent:
    """Successfully parsed voice event variant."""
    kind: string                             # required, Discriminator value 'event'.
    event: InboundVoiceEvent                 # required, Parsed and normalized voice event.

class ParseInboundVoiceInvalidSignature:
    """Signature verification failed variant for voice webhooks."""
    kind: string                             # required, Discriminator value 'invalid_signature'.

class ParseInboundVoiceUnsupportedEvent:
    """Unsupported voice event type variant."""
    kind: string                             # required, Discriminator value 'unsupported_event'.
    event: string                            # required, The unsupported event type identifier.

class ParseInboundVoiceMalformed:
    """Malformed voice webhook payload variant."""
    kind: string                             # required, Discriminator value 'malformed'.

class AnswerWithVoicemailArgs:
    """Arguments for composite voicemail operation (answer + greeting + record + hangup). Simplifies caller logic by avoiding sequential vendor calls and partial-failure states."""
    callControlId: string                    # required, Opaque handle from call_initiated event for control API operations.
    greeting: string                         # required, Greeting played to the caller before recording begins. Plain text; adapter wraps with TTS. Keep it short — operators usually want 'Hi, this is {operator_name}, please leave a message.'
    maxLengthSeconds: number = 120           # optional, Maximum recording length in seconds. Defaults to 120.

class Telephony:
    """Telephony adapter interface. Implementations normalize vendor-specific behavior (Telnyx primary, Twilio fallback, memory for tests). Sprint 3a: SMS surface. Sprint 3c: voice/voicemail surface."""
    vendor: string                           # required, Vendor identifier string (e.g., 'telnyx', 'twilio').

async def sendSms(
    args: SendSmsArgs,
) -> Promise<SendSmsResult>:
    """
    Send outbound SMS from a tenant's reeve number to a customer. Retrieves sender number from signet vault using (vendor, 'sender_number') key. Returns vendor message ID for delivery-status reconciliation.

    Preconditions:
      - args.to must be valid E.164 format (caller's responsibility; adapter does not normalize)
      - args.tenantId must have a sender_number provisioned in signet vault under (vendor, 'sender_number')
      - args.body must not be empty

    Postconditions:
      - Returns SendSmsResult with vendor's externalId for round-trip to messages.external_id
      - Returns actual fromNumber used for dispatch (useful for audit when tenant has multiple numbers)

    Errors:
      - vault_lookup_failure (VaultError): Sender number not found in signet vault for tenantId
      - vendor_api_failure (VendorApiError): Vendor API rejects request (invalid credentials, rate limit, invalid destination)
      - network_failure (NetworkError): Network connectivity issues reaching vendor API

    Side effects: Reads sender_number from signet vault for (vendor, 'sender_number') key, Sends SMS via vendor API (network call to Telnyx/Twilio), May create billable event at vendor
    Idempotent: no
    """
    ...

async def parseInboundSms(
    req: InboundSmsRequest,
) -> Promise<ParseInboundSmsResult>:
    """
    Parse raw vendor webhook (HTTP body + headers) into normalized InboundSmsMessage. Verifies vendor's signature to prevent processing spoofed traffic. Returns discriminated union for message/invalid_signature/unsupported_event/malformed cases.

    Preconditions:
      - req.headers must be lowercased with multi-valued headers comma-separated (caller normalizes)
      - req.body must contain vendor-specific JSON payload
      - Signature verification headers must be present for vendor (e.g., Telnyx-Signature-Ed25519)

    Postconditions:
      - Returns {kind: 'message', message: InboundSmsMessage} on successful parse and signature verification
      - Returns {kind: 'invalid_signature'} if signature verification fails (spoofed traffic)
      - Returns {kind: 'unsupported_event', event: string} if vendor event type not handled
      - Returns {kind: 'malformed'} if payload cannot be parsed

    Errors:
      - signature_verification_failed (ParseInboundSmsResult with kind='invalid_signature'): Webhook signature does not match computed signature (potential spoofed traffic)
          returns_discriminated_union: true
      - unsupported_event_type (ParseInboundSmsResult with kind='unsupported_event'): Vendor webhook event type not in supported list (e.g., delivery receipt when only inbound message expected)
          returns_discriminated_union: true
      - malformed_payload (ParseInboundSmsResult with kind='malformed'): JSON parse failure or missing required fields in vendor payload
          returns_discriminated_union: true

    Side effects: May read vendor signing keys/secrets for signature verification
    Idempotent: no
    """
    ...

async def parseInboundVoice(
    req: InboundSmsRequest,
) -> Promise<ParseInboundVoiceResult>:
    """
    Parse raw vendor voice webhook (HTTP body + headers) into normalized InboundVoiceEvent. Verifies vendor's signature. Handles call_initiated, recording_saved, and transcription_saved events for Sprint 3c voicemail flow.

    Preconditions:
      - req.headers must be lowercased with multi-valued headers comma-separated (caller normalizes)
      - req.body must contain vendor-specific voice event JSON payload
      - Signature verification headers must be present for vendor

    Postconditions:
      - Returns {kind: 'event', event: InboundVoiceEvent} on successful parse and signature verification
      - Returns {kind: 'invalid_signature'} if signature verification fails
      - Returns {kind: 'unsupported_event', event: string} if voice event type not in [call_initiated, recording_saved, transcription_saved]
      - Returns {kind: 'malformed'} if payload cannot be parsed

    Errors:
      - signature_verification_failed (ParseInboundVoiceResult with kind='invalid_signature'): Webhook signature does not match computed signature
          returns_discriminated_union: true
      - unsupported_event_type (ParseInboundVoiceResult with kind='unsupported_event'): Voice event type not in supported list (call_initiated, recording_saved, transcription_saved)
          returns_discriminated_union: true
      - malformed_payload (ParseInboundVoiceResult with kind='malformed'): JSON parse failure or missing required fields in vendor voice webhook
          returns_discriminated_union: true

    Side effects: May read vendor signing keys/secrets for signature verification
    Idempotent: no
    """
    ...

async def answerWithVoicemail(
    args: AnswerWithVoicemailArgs,
) -> Promise<void>:
    """
    Composite voicemail operation: answer call + play TTS greeting + start recording + hangup. Avoids caller needing to issue four sequential vendor API calls or handle partial-failure states. Designed for Sprint 3c voicemail flow; live conversation control (Sprint 3f) gets finer-grained surface.

    Preconditions:
      - args.callControlId must be valid control handle from a call_initiated event
      - args.greeting must not be empty (typically 'Hi, this is {operator_name}, please leave a message.')
      - Call must still be active (not already hung up or failed)

    Postconditions:
      - Call is answered
      - TTS greeting is played to caller
      - Recording is started with maxLengthSeconds limit
      - Call is hung up after recording completes or timeout
      - recording_saved event will be delivered asynchronously via webhook

    Errors:
      - invalid_call_control_id (VendorApiError): callControlId does not reference an active call
      - call_already_terminated (VendorApiError): Call was hung up by customer before answer operation completes
      - vendor_api_failure (VendorApiError): Vendor API rejects control command (rate limit, account issue)
      - network_failure (NetworkError): Network connectivity issues reaching vendor call control API
      - partial_failure (VendorApiError): One of the composite steps fails (e.g., answer succeeds but recording start fails)
          note: Implementations should attempt cleanup (hangup) on partial failure

    Side effects: Answers call via vendor call control API, Plays TTS greeting via vendor API, Starts recording via vendor API, Hangs up call via vendor API, May create billable events at vendor (TTS, recording, call minutes)
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['SendSmsArgs', 'SendSmsResult', 'InboundSmsRequest', 'InboundSmsMessage', 'ParseInboundSmsResult', 'ParseInboundSmsMessage', 'ParseInboundSmsInvalidSignature', 'ParseInboundSmsUnsupportedEvent', 'ParseInboundSmsMalformed', 'InboundVoiceCallInitiated', 'InboundVoiceRecordingSaved', 'InboundVoiceTranscriptionSaved', 'InboundVoiceEvent', 'ParseInboundVoiceResult', 'ParseInboundVoiceEvent', 'ParseInboundVoiceInvalidSignature', 'ParseInboundVoiceUnsupportedEvent', 'ParseInboundVoiceMalformed', 'AnswerWithVoicemailArgs', 'Telephony', 'sendSms', 'VaultError', 'VendorApiError', 'NetworkError', 'parseInboundSms', "ParseInboundSmsResult with kind='invalid_signature'", "ParseInboundSmsResult with kind='unsupported_event'", "ParseInboundSmsResult with kind='malformed'", 'parseInboundVoice', "ParseInboundVoiceResult with kind='invalid_signature'", "ParseInboundVoiceResult with kind='unsupported_event'", "ParseInboundVoiceResult with kind='malformed'", 'answerWithVoicemail']
