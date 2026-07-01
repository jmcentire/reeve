// Inbound-voice orchestrator (voicemail mode). Telnyx delivers a call's
// events asynchronously across three webhooks; this module owns the
// state machine that ties them together:
//
//   1. ingestCallInitiated: customer find-or-create by phone,
//      conversation find-or-create, voice_calls row INSERT, then
//      adapter.answerWithVoicemail to instruct Telnyx to play a
//      greeting and start recording.
//   2. ingestRecordingSaved: download the recording bytes from Telnyx,
//      upload to R2, attach the object key to the voice_calls row.
//      The transcript hasn't arrived yet — Telnyx delivers it on a
//      separate webhook.
//   3. ingestTranscriptionSaved: insert the transcript as a
//      channel='voice' message and link it to the voice_calls row.
//      The downstream draft cycle picks it up just like an inbound
//      SMS.
//
// All three paths are idempotent on (tenant, external_call_id) — Telnyx
// retries on 5xx, so we have to tolerate seeing the same event twice.
//
// Live conversation (Sprint 3f) lands a sibling orchestrator and a
// different state machine.

import { readCappedBytes, ssrfSafeFetch } from '../adapters/net/ssrf-safe-fetch.js';
import type {
  InboundVoiceCallInitiated,
  InboundVoiceRecordingSaved,
  InboundVoiceTranscriptionSaved,
  Telephony,
} from '../adapters/telephony/interface.js';
import type { TenantId, VoiceMode } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import {
  createConversation,
  findConversationByExternalThread,
} from '../persistence/conversations.js';
import { findOrCreateCustomerByPhone } from '../persistence/customer-phones.js';
import { insertInboundVoice } from '../persistence/messages.js';
import {
  type VoiceCall,
  attachRecording,
  attachTranscriptionMessage,
  findVoiceCall,
  recordCallInitiated,
} from '../persistence/voice-calls.js';
import type { ObjectStorage } from '../storage/r2.js';

// Hard cap on a downloaded voicemail recording. Voicemails are short;
// this bounds memory and rejects an absurdly large body (throwing
// ResponseTooLargeError) rather than silently truncating audio.
const MAX_RECORDING_BYTES = 50 * 1024 * 1024;

export interface VoicemailGreetingProvider {
  // Returns the greeting text the adapter should TTS when the voicemail
  // flow answers a call. Per-tenant in v0 — the caller is expected to
  // supply a tenant-specific string. For the design partner this can be
  // operator_business_name + a fixed template.
  greetingFor(tenantId: TenantId): Promise<string>;
}

export interface IngestCallInitiatedArgs {
  readonly tenantId: TenantId;
  readonly adapter: Telephony;
  readonly greetingProvider: VoicemailGreetingProvider;
  readonly event: InboundVoiceCallInitiated;
}

export type IngestCallInitiatedResult =
  | { readonly kind: 'answered'; readonly call: VoiceCall }
  | { readonly kind: 'duplicate'; readonly call: VoiceCall };

export async function ingestCallInitiated(
  args: IngestCallInitiatedArgs,
): Promise<IngestCallInitiatedResult> {
  const { tenantId, adapter, event } = args;

  const customerResult = await findOrCreateCustomerByPhone(tenantId, event.fromNumber);
  // Voice + SMS share a conversation per (vendor, customer phone) so
  // a customer's two channels appear as one thread.
  let conversation = await findConversationByExternalThread(
    tenantId,
    adapter.vendor,
    event.fromNumber,
  );
  if (!conversation) {
    conversation = await createConversation(tenantId, {
      customerId: customerResult.customerId,
      externalThreadVendor: adapter.vendor,
      externalThreadId: event.fromNumber,
    });
  }

  const recorded = await recordCallInitiated(tenantId, {
    externalCallId: event.callId,
    externalVendor: adapter.vendor,
    callControlId: event.callControlId,
    customerId: customerResult.customerId,
    conversationId: conversation.id,
    fromNumber: event.fromNumber,
    toNumber: event.toNumber,
  });

  if (recorded.kind === 'duplicate') {
    logger.debug(
      { tenantId, callId: event.callId },
      'inbound voice: call.initiated retry; not re-answering',
    );
    return { kind: 'duplicate', call: recorded.row };
  }

  const greeting = await args.greetingProvider.greetingFor(tenantId);
  await adapter.answerWithVoicemail({
    callControlId: event.callControlId,
    greeting,
  });

  return { kind: 'answered', call: recorded.row };
}

export interface IngestRecordingSavedArgs {
  readonly tenantId: TenantId;
  readonly adapter: Telephony;
  readonly storage: ObjectStorage;
  readonly fetchImpl?: typeof fetch;
  readonly event: InboundVoiceRecordingSaved;
}

export type IngestRecordingSavedResult =
  | { readonly kind: 'stored'; readonly objectKey: string }
  | { readonly kind: 'unknown_call' }
  | { readonly kind: 'duplicate'; readonly objectKey: string };

export async function ingestRecordingSaved(
  args: IngestRecordingSavedArgs,
): Promise<IngestRecordingSavedResult> {
  const { tenantId, event } = args;

  const existing = await findVoiceCall(tenantId, event.callId);
  if (!existing) {
    // recording.saved before call.initiated would only happen on a
    // missing or out-of-order call.initiated — log and ignore. Telnyx
    // will keep retrying until something gives.
    logger.warn(
      { tenantId, callId: event.callId },
      'inbound voice: recording.saved for unknown call; ignoring',
    );
    return { kind: 'unknown_call' };
  }
  if (existing.recordingObjectKey) {
    return { kind: 'duplicate', objectKey: existing.recordingObjectKey };
  }

  // Download the recording bytes from Telnyx's URL. Telnyx serves
  // recordings without auth from a one-time URL embedded in the
  // webhook; for production we'd want a longer-running fetch with
  // retry, but v0 voicemails are small.
  //
  // The recording URL is external input (webhook payload), so download it
  // through the SSRF-safe fetch: scheme allowlist + DNS range-deny +
  // manual redirect re-validation (a 3xx to an internal host is rejected,
  // not followed), and stream the body under a hard byte cap instead of
  // buffering an unbounded arrayBuffer. Production (no injected transport)
  // uses the pinned node:http(s) path with the real-DNS guard on; only a
  // test that injects a transport forwards skipDnsGuard, so the DNS guard is
  // NEVER disabled in production regardless of transport injection.
  const response = await ssrfSafeFetch(event.recordingUrl, {
    ...(args.fetchImpl ? { fetchImpl: args.fetchImpl, skipDnsGuard: true } : {}),
  });
  if (!response.ok) {
    throw new Error(
      `inbound voice: failed to fetch recording (HTTP ${response.status}) from Telnyx`,
    );
  }
  const buf = await readCappedBytes(response, MAX_RECORDING_BYTES);
  const stored = await args.storage.putRecording({
    tenantId,
    customerId: existing.customerId,
    callId: event.callId,
    extension: event.format,
    body: buf,
    contentType: contentTypeFor(event.format),
  });

  await attachRecording(tenantId, {
    externalCallId: event.callId,
    recordingObjectKey: stored.key,
    recordingFormat: event.format,
    recordingDurationSeconds: event.durationSeconds,
  });

  return { kind: 'stored', objectKey: stored.key };
}

export interface IngestTranscriptionSavedArgs {
  readonly tenantId: TenantId;
  readonly adapter: Telephony;
  readonly event: InboundVoiceTranscriptionSaved;
}

export type IngestTranscriptionSavedResult =
  | { readonly kind: 'inserted'; readonly messageId: string }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'unknown_call' };

export async function ingestTranscriptionSaved(
  args: IngestTranscriptionSavedArgs,
): Promise<IngestTranscriptionSavedResult> {
  const { tenantId, adapter, event } = args;
  const existing = await findVoiceCall(tenantId, event.callId);
  if (!existing) {
    logger.warn(
      { tenantId, callId: event.callId },
      'inbound voice: transcription for unknown call; ignoring',
    );
    return { kind: 'unknown_call' };
  }
  if (existing.messageId) {
    return { kind: 'duplicate' };
  }

  const inserted = await insertInboundVoice(tenantId, {
    conversationId: existing.conversationId,
    customerId: existing.customerId,
    externalId: event.callId,
    externalVendor: adapter.vendor,
    transcript: event.transcript,
    receivedAt: new Date(),
  });
  if (!inserted) {
    // Insert hit ON CONFLICT — somebody else inserted this message
    // between our find and our insert. Treat as duplicate; a follow-up
    // attachTranscriptionMessage call could still work but is
    // unnecessary.
    return { kind: 'duplicate' };
  }

  await attachTranscriptionMessage(tenantId, event.callId, inserted.id);
  return { kind: 'inserted', messageId: inserted.id };
}

function contentTypeFor(format: string): string {
  switch (format) {
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    default:
      return 'application/octet-stream';
  }
}

// Default greeting provider. Branches on the tenant's voice_mode:
//   'voicemail' — terse "leave a message" prompt
//   'live'      — open-ended "how can I help" prompt that captures
//                 more context up front. v0 still records and
//                 transcribes the answer; v0.1 will hand off to a
//                 Telnyx AI Assistant for real turn-taking, but the
//                 'live' policy value is the same.
// Operators can override by replacing this provider.
export class DefaultGreetingProvider implements VoicemailGreetingProvider {
  constructor(
    // Resolves a tenant id to its (business name, voice mode). We
    // don't import tenant persistence here because that adds a coupling
    // jobs/inbound-voice.ts wouldn't otherwise need; the caller wires
    // it up.
    private readonly tenantLookup: (tenantId: TenantId) => Promise<{
      name: string;
      voiceMode: VoiceMode;
    }>,
  ) {}
  async greetingFor(tenantId: TenantId): Promise<string> {
    const { name, voiceMode } = await this.tenantLookup(tenantId);
    if (voiceMode === 'live') {
      return `Hi, you've reached ${name}. I can take a message — please tell me what you need, and ${name} will follow up with you shortly.`;
    }
    return `Hi, you've reached ${name}. Please leave a message after the tone and we'll get back to you.`;
  }
}
