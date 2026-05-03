# === Twilio Telephony Adapter (Stub) (src_adapters_telephony_twilio) v1 ===
#  Dependencies: ./interface.js
# Stub implementation of the Telephony interface for Twilio vendor. All methods throw TwilioNotImplementedError because Twilio's abuse-prevention rules block @reeve.tools registration until operating history exists. Exists to satisfy adapter-selection layer and prove interface implementability by a second vendor. Production code should use Telnyx adapter or in-memory adapter instead.

# Module invariants:
#   - TwilioAdapter.vendor always equals 'twilio'
#   - All TwilioAdapter async methods unconditionally throw TwilioNotImplementedError
#   - TwilioNotImplementedError.code always equals 'TWILIO_NOT_IMPLEMENTED'
#   - TwilioNotImplementedError.name always equals 'TwilioNotImplementedError'
#   - Error messages suggest using Telnyx adapter or src/adapters/telephony/memory.ts

class TwilioNotImplementedError:
    """Custom error thrown by all TwilioAdapter methods. Extends Error with a fixed code property."""
    code: string                             # required, Fixed error code: 'TWILIO_NOT_IMPLEMENTED'
    method: string                           # required, Name of the method that was called
    message: string                          # required, Error message explaining why method is not implemented and suggesting alternatives
    name: string                             # required, Error name: 'TwilioNotImplementedError'

class TwilioAdapter:
    """Stub implementation of Telephony interface for Twilio vendor. All async methods unconditionally throw TwilioNotImplementedError."""
    vendor: string                           # required, Fixed vendor identifier: 'twilio'

def TwilioNotImplementedError.constructor(
    method: string,
) -> TwilioNotImplementedError:
    """
    Creates a TwilioNotImplementedError instance with method-specific error message directing users to Telnyx or memory adapters.

    Postconditions:
      - this.code === 'TWILIO_NOT_IMPLEMENTED'
      - this.name === 'TwilioNotImplementedError'
      - this.message contains method name and alternatives suggestion

    Side effects: Calls super() constructor with formatted error message
    Idempotent: no
    """
    ...

async def TwilioAdapter.sendSms(
    _args: SendSmsArgs,
) -> Promise<SendSmsResult>:
    """
    Stub method for sending SMS. Always throws TwilioNotImplementedError.

    Errors:
      - not_implemented (TwilioNotImplementedError): Always
          code: TWILIO_NOT_IMPLEMENTED
          method: sendSms

    Side effects: none
    Idempotent: no
    """
    ...

async def TwilioAdapter.parseInboundSms(
    _req: InboundSmsRequest,
) -> Promise<ParseInboundSmsResult>:
    """
    Stub method for parsing inbound SMS. Always throws TwilioNotImplementedError.

    Errors:
      - not_implemented (TwilioNotImplementedError): Always
          code: TWILIO_NOT_IMPLEMENTED
          method: parseInboundSms

    Side effects: none
    Idempotent: no
    """
    ...

async def TwilioAdapter.parseInboundVoice(
    _req: InboundSmsRequest,
) -> Promise<ParseInboundVoiceResult>:
    """
    Stub method for parsing inbound voice. Always throws TwilioNotImplementedError.

    Errors:
      - not_implemented (TwilioNotImplementedError): Always
          code: TWILIO_NOT_IMPLEMENTED
          method: parseInboundVoice

    Side effects: none
    Idempotent: no
    """
    ...

async def TwilioAdapter.answerWithVoicemail(
    _args: AnswerWithVoicemailArgs,
) -> Promise<void>:
    """
    Stub method for answering calls with voicemail. Always throws TwilioNotImplementedError.

    Errors:
      - not_implemented (TwilioNotImplementedError): Always
          code: TWILIO_NOT_IMPLEMENTED
          method: answerWithVoicemail

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TwilioNotImplementedError', 'TwilioAdapter']
