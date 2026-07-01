// Gmail outbound sender. Authenticates as the operator's Gmail account
// using stored OAuth tokens; the resulting message appears as sent by
// the operator. We omit the From header — Gmail fills it in with the
// authenticated user's primary address, which avoids the ambiguity of
// "what's the operator's Gmail address" at this layer.

import type { TenantId } from '../../domain/types.js';
import type { SignetClient } from '../../signet/interface.js';
import { ensureFreshAccessToken } from '../../signet/token-refresh.js';
import type { OauthProvider } from '../oauth/interface.js';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from './tenant-sender-interface.js';

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1';

export interface GmailOutboundConfig {
  readonly signet: SignetClient;
  readonly googleOauthProvider: OauthProvider;
  readonly fetchImpl?: typeof fetch;
}

interface SendResponse {
  readonly id: string;
  readonly threadId: string;
}

interface ListResponse {
  readonly messages?: ReadonlyArray<{ readonly id: string; readonly threadId: string }>;
}

// Custom MIME header carrying the deterministic idempotency key. Gmail
// indexes header content for the `q` search operator, so a check-then-
// send can find a message we already dispatched for the same key.
export const REEVE_IDEMPOTENCY_HEADER = 'X-Reeve-Idempotency-Key';

export class GmailTenantSender implements TenantEmailSender {
  readonly vendor = 'google';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: GmailOutboundConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async send(args: {
    tenantId: TenantId;
    message: TenantOutboundEmail;
    idempotencyKey?: string;
  }): Promise<TenantOutboundResult> {
    const accessToken = await ensureFreshAccessToken({
      tenantId: args.tenantId,
      vendor: 'google',
      signet: this.config.signet,
      oauthProvider: this.config.googleOauthProvider,
    });

    // GAP-F-007: Gmail has no native Idempotency-Key. Check-then-send —
    // if a prior attempt for this key already landed in the mailbox
    // (crash after send, before the local markActionShipped commit), find
    // it and return its ids instead of dispatching a duplicate.
    if (args.idempotencyKey) {
      const existing = await this.findSentByIdempotencyKey(accessToken, args.idempotencyKey);
      if (existing) return existing;
    }

    const raw = buildRfc5322(args.message, args.idempotencyKey);
    const encoded = Buffer.from(raw, 'utf8').toString('base64url');

    const body: { raw: string; threadId?: string } = { raw: encoded };
    if (args.message.externalThreadId) {
      body.threadId = args.message.externalThreadId;
    }

    const res = await this.fetchImpl(`${GMAIL_API}/users/me/messages/send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`gmail messages.send failed: ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as SendResponse;
    return { externalId: data.id, externalThreadId: data.threadId };
  }

  // Probe the mailbox for a message we already sent carrying this
  // idempotency key. Returns its ids if found, null otherwise. A probe
  // error is non-fatal: we log nothing here (no logger in adapters) and
  // fall through to send — the worst case is the duplicate we were
  // guarding against, which is no worse than the pre-F-007 behavior.
  private async findSentByIdempotencyKey(
    accessToken: string,
    key: string,
  ): Promise<TenantOutboundResult | null> {
    const query = `${REEVE_IDEMPOTENCY_HEADER}:${key}`;
    const url = `${GMAIL_API}/users/me/messages?q=${encodeURIComponent(query)}&maxResults=1`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch {
      return null;
    }
    if (!res.ok) return null;
    const data = (await res.json()) as ListResponse;
    const hit = data.messages?.[0];
    return hit ? { externalId: hit.id, externalThreadId: hit.threadId } : null;
  }
}

// SEQ7: a header value that would break RFC 5322 line framing. A CR or LF
// embedded in a recipient, message-id, or any other header value lets an
// attacker inject additional headers (a hidden `Bcc:` that silently
// exfiltrates the reply) or a forged body. We refuse to emit such a message
// rather than strip the newline: a CR/LF in an address or message-id is never
// legitimate, and rejecting fails closed. Thrown before any bytes reach Gmail.
export class EmailHeaderInjectionError extends Error {
  constructor(
    readonly headerName: string,
    readonly value: string,
  ) {
    super(
      `refusing to send email: ${headerName} header value contains a CR or LF (possible header injection)`,
    );
    this.name = 'EmailHeaderInjectionError';
  }
}

// Guard every interpolated header value against CRLF injection. Returns the
// value unchanged when safe; throws EmailHeaderInjectionError otherwise. The
// Subject is the one header that does NOT flow through here — it is
// MIME-encoded via encodeHeader(), whose non-ASCII base64 path already
// neutralizes any control character (a CR/LF forces the encoded branch since
// they are not in the printable-ASCII fast-path set).
function assertHeaderValueSafe(headerName: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new EmailHeaderInjectionError(headerName, value);
  }
  return value;
}

// Builds an RFC 5322 message. Text-only body for v0; multipart/alternative
// with HTML lands when the agent's drafts justify it. Headers are minimal:
// To, Subject, optional CC and In-Reply-To. We omit From — Gmail fills it
// in with the authenticated account.
//
// SEQ7: every interpolated header value is validated against CRLF injection
// (assertHeaderValueSafe). A crafted recipient/cc/message-id/idempotency-key
// that smuggles a newline is rejected here rather than emitted as extra
// headers or a forged body.
export function buildRfc5322(msg: TenantOutboundEmail, idempotencyKey?: string): string {
  const lines: string[] = [];
  lines.push(`To: ${assertHeaderValueSafe('To', msg.to)}`);
  if (msg.cc && msg.cc.length > 0) {
    const cc = msg.cc.map((address) => assertHeaderValueSafe('Cc', address));
    lines.push(`Cc: ${cc.join(', ')}`);
  }
  lines.push(`Subject: ${encodeHeader(msg.subject)}`);
  // GAP-F-007: stamp the idempotency key as a custom header so a later
  // check-then-send probe can find this message.
  if (idempotencyKey) {
    lines.push(
      `${REEVE_IDEMPOTENCY_HEADER}: ${assertHeaderValueSafe(REEVE_IDEMPOTENCY_HEADER, idempotencyKey)}`,
    );
  }
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('Content-Transfer-Encoding: 7bit');
  if (msg.inReplyToMessageId) {
    const wrapped = assertHeaderValueSafe('In-Reply-To', wrapMessageId(msg.inReplyToMessageId));
    lines.push(`In-Reply-To: ${wrapped}`);
    lines.push(`References: ${wrapped}`);
  }
  lines.push('');
  lines.push(msg.bodyText);
  return lines.join('\r\n');
}

// Wraps a message id with angle brackets if it isn't already.
function wrapMessageId(id: string): string {
  if (id.startsWith('<') && id.endsWith('>')) return id;
  return `<${id}>`;
}

// Encodes a Subject header in MIME base64 form if it contains non-ASCII.
function encodeHeader(value: string): string {
  // ASCII-printable fast path — no encoding needed.
  if (/^[ -~]*$/.test(value)) return value;
  const encoded = Buffer.from(value, 'utf8').toString('base64');
  return `=?utf-8?B?${encoded}?=`;
}
