// Telephony adapter interface. Implementations: telnyx.ts (primary,
// per the project decision), twilio.ts (fallback), memory.ts (tests).
//
// v0 surface — only what Sprint 3 part 3a exercises:
//   - sendSms: outbound text from a tenant's reeve number to a customer.
//   - parseInboundSms: turn a raw vendor webhook (HTTP body + headers)
//     into a normalized inbound message shape, *and* verify the
//     vendor's signature so we don't process spoofed traffic.
//
// Deferred to 3b+:
//   - placeCall and the voice surface (Sprint 3c).
//   - provisionNumber (Sprint 3e — script-driven, not adapter-driven).
//
// The per-tenant sender phone number is held in the signet vault under
// (vendor, 'sender_number'). The adapter pulls it on send; passing it
// in explicitly would invite the agent layer to forge a sender, which
// is not a thing we want to make easy.

import type { TenantId } from '../../domain/types.js';

export interface SendSmsArgs {
  readonly tenantId: TenantId;
  // E.164 destination, e.g. "+15551234567". The adapter does not
  // normalize — caller is responsible. Most production paths get this
  // from a customer record where it was normalized at ingest time.
  readonly to: string;
  readonly body: string;
  // GAP-F-007: deterministic idempotency key derived from the source
  // action / operation id. Passed to Telnyx as the `Idempotency-Key`
  // header so a retry of the same send (e.g. the reconciler re-runs the
  // op after a crash) dedupes vendor-side rather than dispatching a
  // second message. Optional so non-shipper callers (tests, ad-hoc
  // sends) need not supply one.
  readonly idempotencyKey?: string;
}

export interface SendSmsResult {
  // Vendor's message id; round-tripped to messages.external_id for
  // delivery-status reconciliation later. Telnyx returns a UUID; Twilio
  // returns an SMxx... id. We do not care about the shape — only that
  // it round-trips.
  readonly externalId: string;
  // The sender number the message was actually dispatched from. Useful
  // for audit when a tenant has multiple numbers; for v0 every tenant
  // has one.
  readonly fromNumber: string;
}

export interface InboundSmsRequest {
  // The HTTP body — raw bytes or string. Implementations parse the
  // vendor's specific JSON shape.
  readonly body: string;
  // Lowercased header map, with multi-valued headers folded comma-
  // separated. Hono's c.req.header(name) gives case-insensitive
  // values; the caller normalizes before calling us so signature
  // verification can find the headers it needs.
  readonly headers: Readonly<Record<string, string>>;
}

export interface InboundSmsMessage {
  readonly externalId: string;
  // Sender (the customer). E.164 if the vendor delivers it that way.
  readonly fromNumber: string;
  // Receiver (the tenant's reeve number).
  readonly toNumber: string;
  readonly body: string;
  readonly receivedAt: Date;
  // Vendor passthrough for round-tripping anything we don't model
  // explicitly — encoding type, segment count, etc.
  readonly raw: Record<string, unknown>;
}

export type ParseInboundSmsResult =
  | { readonly kind: 'message'; readonly message: InboundSmsMessage }
  | { readonly kind: 'invalid_signature' }
  | { readonly kind: 'unsupported_event'; readonly event: string }
  | { readonly kind: 'malformed' };

// Voice event types we care about in 3c (voicemail flow).
//   - call_initiated: a customer dialed the tenant's number. Adapter
//     should answer + play a greeting + record + hangup. (Sprint 3c.)
//   - recording_saved: Telnyx finished writing a recording. Includes a
//     URL we fetch to upload to R2.
//   - transcription_saved: Telnyx finished transcribing. Includes the
//     transcript text and a link to the transcribed call.
// Live conversation lands in 3f and adds more event variants.
export interface InboundVoiceCallInitiated {
  readonly kind: 'call_initiated';
  readonly callId: string;
  readonly callControlId: string; // opaque handle for control API
  readonly fromNumber: string;
  readonly toNumber: string;
  readonly initiatedAt: Date;
  readonly raw: Record<string, unknown>;
}

export interface InboundVoiceRecordingSaved {
  readonly kind: 'recording_saved';
  readonly callId: string;
  readonly recordingId: string;
  readonly recordingUrl: string;
  readonly format: string; // 'mp3' | 'wav'
  readonly durationSeconds: number;
  readonly raw: Record<string, unknown>;
}

export interface InboundVoiceTranscriptionSaved {
  readonly kind: 'transcription_saved';
  readonly callId: string;
  readonly transcriptionId: string;
  readonly transcript: string;
  readonly language: string | null;
  readonly raw: Record<string, unknown>;
}

export type InboundVoiceEvent =
  | InboundVoiceCallInitiated
  | InboundVoiceRecordingSaved
  | InboundVoiceTranscriptionSaved;

export type ParseInboundVoiceResult =
  | { readonly kind: 'event'; readonly event: InboundVoiceEvent }
  | { readonly kind: 'invalid_signature' }
  | { readonly kind: 'unsupported_event'; readonly event: string }
  | { readonly kind: 'malformed' };

// Voicemail-mode call control. The adapter implements one composite
// operation (answer + greeting + record + hangup) so callers don't need
// to issue four sequential vendor calls or model the partial-failure
// states themselves. Live conversation control (Sprint 3f) gets its own
// finer-grained surface.
export interface AnswerWithVoicemailArgs {
  readonly callControlId: string;
  // Greeting played to the caller before recording begins. Plain text;
  // adapter wraps with TTS. Keep it short — operators usually want
  // "Hi, this is {operator_name}, please leave a message."
  readonly greeting: string;
  readonly maxLengthSeconds?: number; // default 120
}

export interface Telephony {
  readonly vendor: string;
  sendSms(args: SendSmsArgs): Promise<SendSmsResult>;
  parseInboundSms(req: InboundSmsRequest): Promise<ParseInboundSmsResult>;

  // Voice surface (Sprint 3c voicemail flow):
  parseInboundVoice(req: InboundSmsRequest): Promise<ParseInboundVoiceResult>;
  answerWithVoicemail(args: AnswerWithVoicemailArgs): Promise<void>;
}
