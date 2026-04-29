// Twilio telephony adapter — STUB ONLY.
//
// Twilio is the documented v0 fallback to Telnyx. The implementation is
// a stub for now because Twilio's abuse-prevention rules don't accept
// `@reeve.tools` registrations until reeve has operating history. We
// can't sign up, so we can't run contract tests against the real API,
// so we don't ship a real implementation. Real behavior lands once the
// proof-of-concept design partner is in production.
//
// Until then this class exists so:
//   - the adapter-selection layer doesn't have a hole at "twilio",
//   - the Telephony interface is provably implementable by a second
//     vendor (the contract tests for both run against the same
//     interface),
//   - the moment we can register, swapping in real internals does not
//     touch any caller.
//
// Calling sendSms in production throws TwilioNotImplementedError. Tests
// that need a Twilio surface for round-tripping should use the in-memory
// adapter (memory.ts) instead.

import type {
  AnswerWithVoicemailArgs,
  InboundSmsRequest,
  ParseInboundSmsResult,
  ParseInboundVoiceResult,
  SendSmsArgs,
  SendSmsResult,
  Telephony,
} from './interface.js';

export class TwilioNotImplementedError extends Error {
  readonly code = 'TWILIO_NOT_IMPLEMENTED';
  constructor(method: string) {
    super(
      `twilio adapter: ${method} is not yet implemented (awaiting registration; reeve.tools cannot complete Twilio onboarding pre-POC). Use the Telnyx adapter or src/adapters/telephony/memory.ts.`,
    );
    this.name = 'TwilioNotImplementedError';
  }
}

export class TwilioAdapter implements Telephony {
  readonly vendor = 'twilio';

  async sendSms(_args: SendSmsArgs): Promise<SendSmsResult> {
    throw new TwilioNotImplementedError('sendSms');
  }

  async parseInboundSms(_req: InboundSmsRequest): Promise<ParseInboundSmsResult> {
    throw new TwilioNotImplementedError('parseInboundSms');
  }

  async parseInboundVoice(_req: InboundSmsRequest): Promise<ParseInboundVoiceResult> {
    throw new TwilioNotImplementedError('parseInboundVoice');
  }

  async answerWithVoicemail(_args: AnswerWithVoicemailArgs): Promise<void> {
    throw new TwilioNotImplementedError('answerWithVoicemail');
  }
}
