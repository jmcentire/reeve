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

export class GmailTenantSender implements TenantEmailSender {
  readonly vendor = 'google';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: GmailOutboundConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async send(args: {
    tenantId: TenantId;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    const accessToken = await ensureFreshAccessToken({
      tenantId: args.tenantId,
      vendor: 'google',
      signet: this.config.signet,
      oauthProvider: this.config.googleOauthProvider,
    });

    const raw = buildRfc5322(args.message);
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
}

// Builds an RFC 5322 message. Text-only body for v0; multipart/alternative
// with HTML lands when the agent's drafts justify it. Headers are minimal:
// To, Subject, optional CC and In-Reply-To. We omit From — Gmail fills it
// in with the authenticated account.
export function buildRfc5322(msg: TenantOutboundEmail): string {
  const lines: string[] = [];
  lines.push(`To: ${msg.to}`);
  if (msg.cc && msg.cc.length > 0) {
    lines.push(`Cc: ${msg.cc.join(', ')}`);
  }
  lines.push(`Subject: ${encodeHeader(msg.subject)}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('Content-Transfer-Encoding: 7bit');
  if (msg.inReplyToMessageId) {
    const wrapped = wrapMessageId(msg.inReplyToMessageId);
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
