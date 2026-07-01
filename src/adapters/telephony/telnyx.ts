// Telnyx telephony adapter. Primary v0 vendor (per the project
// decision; Twilio is the fallback under the same interface in 3b).
//
// Outbound: POST /v2/messages with {from, to, text}. The from number is
// per-tenant, pulled from the signet vault at (tenant, 'telnyx',
// 'sender_number'). The API key is platform-level (one Messaging
// Profile across all tenants in v0); per-tenant API keys land if a
// future operator brings their own Telnyx account.
//
// Inbound: webhook verification uses Ed25519 with Telnyx's public
// signing key (one per Messaging Profile). The signed payload is
// `{timestamp}|{raw_body}`. We require both `telnyx-signature-ed25519`
// and `telnyx-timestamp` headers; either missing → invalid_signature
// (do not process).
//
// We don't add the Telnyx SDK as a dependency. The REST surface we hit
// is small and stable, and we want the same fetch-injectable testability
// as the Stripe importer (StripeClientFacade pattern). Production uses
// native fetch; tests pass a fake.

import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { TenantId } from '../../domain/types.js';
import type { SignetClient } from '../../signet/interface.js';
import type {
  AnswerWithVoicemailArgs,
  InboundSmsMessage,
  InboundSmsRequest,
  InboundVoiceEvent,
  ParseInboundSmsResult,
  ParseInboundVoiceResult,
  SendSmsArgs,
  SendSmsResult,
  Telephony,
} from './interface.js';

const VENDOR = 'telnyx';
const SENDER_NUMBER_KEY = 'sender_number';
const DEFAULT_API_BASE = 'https://api.telnyx.com';
// Telnyx documents a 5-minute replay window; we mirror that to bound
// signature replay attacks. Time is checked against the timestamp the
// adapter received the webhook at — not local time at parse time —
// so a slow consumer doesn't trip on its own latency.
const SIGNATURE_TOLERANCE_MS = 5 * 60_000;

export interface TelnyxAdapterConfig {
  // Platform-level API key. Single Messaging Profile across all v0
  // tenants. Fetched from `~/.profile` or the runtime secret store at
  // boot.
  readonly apiKey: string;
  // Public key matching the Messaging Profile's signing key. PEM-encoded
  // SubjectPublicKeyInfo (`-----BEGIN PUBLIC KEY-----...-----END PUBLIC
  // KEY-----`). When this is null, parseInboundSms rejects every
  // request with invalid_signature — guards against accidental no-op
  // verification in dev environments.
  readonly publicSigningKeyPem: string | null;
  readonly signet: SignetClient;
  // Replaceable for tests.
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
  // Replaceable for tests so we can simulate "this webhook arrived
  // 10 minutes ago" without actually waiting.
  readonly nowMs?: () => number;
}

export class TelnyxAdapter implements Telephony {
  readonly vendor = VENDOR;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  constructor(private readonly config: TelnyxAdapterConfig) {
    this.apiBase = config.apiBase ?? DEFAULT_API_BASE;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  async sendSms(args: SendSmsArgs): Promise<SendSmsResult> {
    const fromNumber = await this.senderNumberFor(args.tenantId);
    const url = `${this.apiBase}/v2/messages`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.config.apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
    // GAP-F-007: a deterministic Idempotency-Key so a retried send of the
    // same shipper action does not dispatch a second message. Telnyx
    // dedupes by this header within its idempotency window.
    if (args.idempotencyKey) {
      headers['Idempotency-Key'] = args.idempotencyKey;
    }
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ from: fromNumber, to: args.to, text: args.body }),
    });
    if (!response.ok) {
      const errBody = await safeText(response);
      throw new Error(`telnyx sendSms: HTTP ${response.status} — ${errBody.slice(0, 500)}`);
    }
    const json = (await response.json()) as TelnyxSendResponse;
    const externalId = json.data?.id;
    if (!externalId) {
      throw new Error('telnyx sendSms: response missing data.id');
    }
    return { externalId, fromNumber };
  }

  async parseInboundSms(req: InboundSmsRequest): Promise<ParseInboundSmsResult> {
    const verified = this.verifyAndParse(req);
    if (verified.kind !== 'json') return verified;
    return shapeInboundEvent(verified.parsed);
  }

  async parseInboundVoice(req: InboundSmsRequest): Promise<ParseInboundVoiceResult> {
    const verified = this.verifyAndParse(req);
    if (verified.kind !== 'json') return verified;
    return shapeInboundVoiceEvent(verified.parsed);
  }

  async answerWithVoicemail(args: AnswerWithVoicemailArgs): Promise<void> {
    // Voicemail composite: (a) answer the call, (b) speak the greeting,
    // (c) start recording, (d) hang up. Telnyx's call-control surface
    // exposes each as a separate POST to /v2/calls/<id>/actions/<verb>.
    // We chain them sequentially; if any step fails, the rest are skipped
    // and the error bubbles. For v0 the greeting is plain TTS using the
    // default voice (Polly Joanna or whatever the Messaging Profile is
    // configured for); operator-tunable voice arrives in 3f.
    const maxLengthSeconds = args.maxLengthSeconds ?? 120;
    await this.callControl(args.callControlId, 'answer', {});
    await this.callControl(args.callControlId, 'speak', {
      payload: args.greeting,
      voice: 'female',
      language: 'en-US',
    });
    await this.callControl(args.callControlId, 'record_start', {
      format: 'mp3',
      channels: 'single',
      max_length: maxLengthSeconds,
      // Ask Telnyx to deliver a transcription when the recording is
      // saved — saves us from issuing a separate transcription request.
      transcription: true,
      transcription_language: 'en',
    });
    // Telnyx ends the recording and hangs up automatically when the
    // caller hangs up, so we don't issue a hangup ourselves. If the
    // caller stays silent past max_length the recording stops; the
    // recording_saved webhook fires either way.
  }

  private async callControl(
    callControlId: string,
    action: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const url = `${this.apiBase}/v2/calls/${encodeURIComponent(callControlId)}/actions/${action}`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const err = await safeText(response);
      throw new Error(
        `telnyx call control ${action}: HTTP ${response.status} — ${err.slice(0, 500)}`,
      );
    }
  }

  // Shared signature verification + JSON parse. Both SMS and voice
  // events come in on Telnyx-signed bodies with the same scheme; only
  // the routed path differs.
  private verifyAndParse(
    req: InboundSmsRequest,
  ): { kind: 'json'; parsed: unknown } | { kind: 'invalid_signature' } | { kind: 'malformed' } {
    if (!this.config.publicSigningKeyPem) return { kind: 'invalid_signature' };
    const sigB64 = req.headers['telnyx-signature-ed25519'];
    const tsHeader = req.headers['telnyx-timestamp'];
    if (!sigB64 || !tsHeader) return { kind: 'invalid_signature' };

    const ts = Number(tsHeader);
    if (!Number.isFinite(ts)) return { kind: 'invalid_signature' };
    const tsMs = ts * 1000;
    if (Math.abs(this.nowMs() - tsMs) > SIGNATURE_TOLERANCE_MS) {
      return { kind: 'invalid_signature' };
    }

    const signedPayload = `${tsHeader}|${req.body}`;
    let valid = false;
    try {
      const sigBytes = Buffer.from(sigB64, 'base64');
      const publicKey = createPublicKey(this.config.publicSigningKeyPem);
      valid = cryptoVerify(null, Buffer.from(signedPayload, 'utf8'), publicKey, sigBytes);
    } catch {
      return { kind: 'invalid_signature' };
    }
    if (!valid) return { kind: 'invalid_signature' };

    let parsed: unknown;
    try {
      parsed = JSON.parse(req.body);
    } catch {
      return { kind: 'malformed' };
    }
    return { kind: 'json', parsed };
  }

  private async senderNumberFor(tenantId: TenantId): Promise<string> {
    const cred = await this.config.signet.get(tenantId, VENDOR, SENDER_NUMBER_KEY);
    if (!cred) {
      throw new Error(
        `telnyx adapter: no sender_number in vault for tenant ${tenantId} (provision the tenant's Telnyx number first)`,
      );
    }
    return cred.value;
  }
}

interface TelnyxSendResponse {
  readonly data?: { readonly id?: string };
}

function shapeInboundEvent(parsed: unknown): ParseInboundSmsResult {
  if (!parsed || typeof parsed !== 'object') return { kind: 'malformed' };
  const root = parsed as Record<string, unknown>;
  const data = root.data as Record<string, unknown> | undefined;
  if (!data) return { kind: 'malformed' };
  const eventType = typeof data.event_type === 'string' ? data.event_type : null;
  // Telnyx sends a few SMS-related event types: message.received (the
  // one we care about for inbound), message.sent / message.finalized
  // (delivery callbacks). For 3a we only handle message.received;
  // delivery callbacks land in 3b alongside the webhook route.
  if (eventType !== 'message.received') {
    return { kind: 'unsupported_event', event: eventType ?? 'unknown' };
  }

  const payload = data.payload as Record<string, unknown> | undefined;
  if (!payload) return { kind: 'malformed' };

  const externalId = readString(payload.id);
  const fromObj = payload.from as Record<string, unknown> | undefined;
  const toArr = payload.to as readonly Record<string, unknown>[] | undefined;
  const text = readString(payload.text) ?? '';
  const receivedAtRaw = readString(payload.received_at);

  const fromNumber = readString(fromObj?.phone_number);
  // Telnyx delivers `to` as an array even for SMS (Messaging Profile
  // can have multiple numbers). Use the first.
  const toNumber = toArr && toArr.length > 0 ? readString(toArr[0]?.phone_number) : null;

  if (!externalId || !fromNumber || !toNumber) return { kind: 'malformed' };

  const message: InboundSmsMessage = {
    externalId,
    fromNumber,
    toNumber,
    body: text,
    receivedAt: receivedAtRaw ? new Date(receivedAtRaw) : new Date(),
    raw: payload,
  };
  return { kind: 'message', message };
}

// Voice event shapes. Telnyx fires these event types we care about:
//   - call.initiated — a call has reached our number; we should answer.
//   - call.recording.saved — Telnyx finished writing a recording.
//   - call.transcription — Telnyx finished transcribing the recording.
// Other event types (call.answered, call.hangup, call.machine.detection.ended)
// are fine but ignored by 3c — the voicemail flow doesn't need them.
function shapeInboundVoiceEvent(parsed: unknown): ParseInboundVoiceResult {
  if (!parsed || typeof parsed !== 'object') return { kind: 'malformed' };
  const root = parsed as Record<string, unknown>;
  const data = root.data as Record<string, unknown> | undefined;
  if (!data) return { kind: 'malformed' };
  const eventType = typeof data.event_type === 'string' ? data.event_type : null;
  const payload = data.payload as Record<string, unknown> | undefined;
  if (!eventType || !payload) return { kind: 'malformed' };

  if (eventType === 'call.initiated') {
    const callId = readString(payload.call_session_id) ?? readString(payload.call_leg_id);
    const callControlId = readString(payload.call_control_id);
    const fromNumber = readString(payload.from);
    const toNumber = readString(payload.to);
    const startTime = readString(payload.start_time);
    if (!callId || !callControlId || !fromNumber || !toNumber) {
      return { kind: 'malformed' };
    }
    const event: InboundVoiceEvent = {
      kind: 'call_initiated',
      callId,
      callControlId,
      fromNumber,
      toNumber,
      initiatedAt: startTime ? new Date(startTime) : new Date(),
      raw: payload,
    };
    return { kind: 'event', event };
  }

  if (eventType === 'call.recording.saved') {
    const callId = readString(payload.call_session_id) ?? readString(payload.call_leg_id);
    const recordingId = readString(payload.recording_id) ?? readString(payload.id);
    // Telnyx delivers a recording_urls object: { mp3: '...', wav: '...' }.
    // We pick mp3 for compactness.
    const urls = payload.recording_urls as Record<string, unknown> | undefined;
    const recordingUrl = readString(urls?.mp3) ?? readString(urls?.wav);
    const format = urls?.mp3 ? 'mp3' : 'wav';
    const duration = recordingDurationSeconds(payload);
    if (!callId || !recordingId || !recordingUrl) return { kind: 'malformed' };
    const event: InboundVoiceEvent = {
      kind: 'recording_saved',
      callId,
      recordingId,
      recordingUrl,
      format,
      durationSeconds: duration,
      raw: payload,
    };
    return { kind: 'event', event };
  }

  if (eventType === 'call.transcription') {
    const callId = readString(payload.call_session_id) ?? readString(payload.call_leg_id);
    const transcriptionId = readString(payload.transcription_id) ?? readString(payload.id);
    const data2 = payload.transcription_data as Record<string, unknown> | undefined;
    const transcript = readString(data2?.transcript) ?? readString(payload.transcript);
    const language = readString(data2?.language) ?? readString(payload.language);
    if (!callId || !transcriptionId || !transcript) return { kind: 'malformed' };
    const event: InboundVoiceEvent = {
      kind: 'transcription_saved',
      callId,
      transcriptionId,
      transcript,
      language,
      raw: payload,
    };
    return { kind: 'event', event };
  }

  return { kind: 'unsupported_event', event: eventType };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// Recording length in whole seconds. Telnyx's `call.recording.saved`
// payload does not always carry the same field, so we prefer an explicit
// duration when present (some Messaging Profiles emit `duration_millis`)
// and otherwise derive it from the recording's start/end timestamps. A
// missing/unusable span yields 0 rather than throwing — a recording with an
// unknown length is still worth storing. (The old code hardcoded 0, so every
// voicemail was persisted as zero-length.)
function recordingDurationSeconds(payload: Record<string, unknown>): number {
  const explicitMs = readFiniteNumber(payload.duration_millis);
  if (explicitMs !== null) return Math.max(0, Math.round(explicitMs / 1000));
  const explicitSecs = readFiniteNumber(payload.duration_secs);
  if (explicitSecs !== null) return Math.max(0, Math.round(explicitSecs));

  const startedAt = readInstantMs(payload.recording_started_at);
  const endedAt = readInstantMs(payload.recording_ended_at);
  if (startedAt !== null && endedAt !== null && endedAt >= startedAt) {
    return Math.round((endedAt - startedAt) / 1000);
  }
  return 0;
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readInstantMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
