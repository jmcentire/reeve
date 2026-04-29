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
  InboundSmsMessage,
  InboundSmsRequest,
  ParseInboundSmsResult,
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
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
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
    if (!this.config.publicSigningKeyPem) return { kind: 'invalid_signature' };
    const sigB64 = req.headers['telnyx-signature-ed25519'];
    const tsHeader = req.headers['telnyx-timestamp'];
    if (!sigB64 || !tsHeader) return { kind: 'invalid_signature' };

    const ts = Number(tsHeader);
    if (!Number.isFinite(ts)) return { kind: 'invalid_signature' };
    // Telnyx sends Unix seconds. Convert to ms for tolerance check.
    const tsMs = ts * 1000;
    if (Math.abs(this.nowMs() - tsMs) > SIGNATURE_TOLERANCE_MS) {
      return { kind: 'invalid_signature' };
    }

    const signedPayload = `${tsHeader}|${req.body}`;
    let valid = false;
    try {
      const sigBytes = Buffer.from(sigB64, 'base64');
      const publicKey = createPublicKey(this.config.publicSigningKeyPem);
      // Ed25519: passing null algorithm tells node:crypto to use the key's algorithm.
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
    return shapeInboundEvent(parsed);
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

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}
