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

// The whole telephony adapter for the v0 SMS path. Voice is deferred.
// Implementations also expose a `vendor` string for logging and for the
// adapter-selection layer to identify which adapter handled a request.
export interface Telephony {
  readonly vendor: string;
  sendSms(args: SendSmsArgs): Promise<SendSmsResult>;
  parseInboundSms(req: InboundSmsRequest): Promise<ParseInboundSmsResult>;
}
