// Gmail inbound message fetcher. Polls via the Gmail REST API using the
// operator's stored OAuth tokens. Token refresh handled by the Signet
// helper; this adapter only deals with HTTP and message parsing.
//
// Cursor model: we use the unix timestamp (in seconds) of the most
// recent message we've ingested. Each poll queries for messages
// `newer_than:<delta>` or `after:<timestamp>` and advances the cursor.
// This is deliberately simpler than Gmail's history API (which requires
// holding the historyId from a prior list call) — the trade-off is that
// gaps can occur if a message is deleted between polls, which we
// accept for v0.

import type { SignetClient } from '../../signet/interface.js';
import { ensureFreshAccessToken } from '../../signet/token-refresh.js';
import type { OauthProvider } from '../oauth/interface.js';
import type {
  FetchInboundArgs,
  FetchInboundResult,
  InboundEmailFetcher,
  InboundEmailMessage,
} from './inbound-interface.js';

const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1';

export interface GmailInboundConfig {
  readonly signet: SignetClient;
  readonly googleOauthProvider: OauthProvider;
  readonly fetchImpl?: typeof fetch;
}

interface MessagesListResponse {
  readonly messages?: readonly { id: string; threadId: string }[];
  readonly nextPageToken?: string;
}

interface MessageHeader {
  readonly name: string;
  readonly value: string;
}

interface MessagePart {
  readonly partId?: string;
  readonly mimeType?: string;
  readonly headers?: readonly MessageHeader[];
  readonly body?: { data?: string };
  readonly parts?: readonly MessagePart[];
}

interface MessageResponse {
  readonly id: string;
  readonly threadId: string;
  readonly historyId?: string;
  readonly internalDate?: string; // milliseconds-since-epoch as string
  readonly payload?: MessagePart;
}

export class GmailInboundFetcher implements InboundEmailFetcher {
  readonly vendor = 'google';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: GmailInboundConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async fetch(args: FetchInboundArgs): Promise<FetchInboundResult> {
    const accessToken = await ensureFreshAccessToken({
      tenantId: args.tenantId,
      vendor: 'google',
      signet: this.config.signet,
      oauthProvider: this.config.googleOauthProvider,
    });

    const sinceTimestamp =
      parseCursor(args.cursor) ?? toUnixSeconds(args.bootstrapSince ?? hoursAgo(1));
    const limit = args.limit ?? 50;

    const listUrl = new URL(`${GMAIL_API}/users/me/messages`);
    listUrl.searchParams.set('q', `after:${sinceTimestamp}`);
    listUrl.searchParams.set('maxResults', String(Math.min(limit, 500)));

    const listRes = await this.fetchImpl(listUrl.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!listRes.ok) {
      throw new Error(`gmail messages.list failed: ${listRes.status} ${await listRes.text()}`);
    }
    const list = (await listRes.json()) as MessagesListResponse;
    const ids = list.messages ?? [];
    if (ids.length === 0) {
      return { messages: [], nextCursor: cursorOf(sinceTimestamp), hasMore: false };
    }

    // Fetch each message in order. Gmail returns most-recent-first; reverse
    // so we ingest oldest-first and the cursor advances monotonically.
    const messages: InboundEmailMessage[] = [];
    for (const m of [...ids].reverse()) {
      const detail = await this.fetchMessage(accessToken, m.id);
      messages.push(detail);
    }

    const newestSeconds = messages.length
      ? Math.floor((messages[messages.length - 1]?.receivedAt.getTime() ?? 0) / 1000)
      : sinceTimestamp;
    return {
      messages,
      nextCursor: cursorOf(Math.max(newestSeconds, sinceTimestamp)),
      hasMore: Boolean(list.nextPageToken),
    };
  }

  private async fetchMessage(accessToken: string, id: string): Promise<InboundEmailMessage> {
    const url = `${GMAIL_API}/users/me/messages/${encodeURIComponent(id)}?format=full`;
    const res = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw new Error(`gmail messages.get failed: ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as MessageResponse;
    return parseGmailMessage(data);
  }
}

function parseGmailMessage(msg: MessageResponse): InboundEmailMessage {
  const headers = msg.payload?.headers ?? [];
  const headerMap = new Map(headers.map((h) => [h.name.toLowerCase(), h.value] as const));
  const from = headerMap.get('from') ?? '';
  const fromAddress = extractEmailAddress(from);
  const to = parseAddresses(headerMap.get('to') ?? '');
  const subject = headerMap.get('subject') ?? '';
  const inReplyTo = headerMap.get('in-reply-to') ?? null;
  const receivedAtMs = msg.internalDate ? Number(msg.internalDate) : Date.now();

  const { text, html } = extractBodies(msg.payload);

  return {
    externalId: msg.id,
    externalThreadId: msg.threadId,
    from,
    fromAddress,
    to,
    subject,
    bodyText: text,
    bodyHtml: html,
    receivedAt: new Date(receivedAtMs),
    inReplyToExternalId: inReplyTo,
    raw: msg.historyId ? { historyId: msg.historyId } : {},
  };
}

function extractBodies(payload: MessagePart | undefined): {
  text: string | null;
  html: string | null;
} {
  let text: string | null = null;
  let html: string | null = null;
  function walk(part: MessagePart | undefined) {
    if (!part) return;
    const mime = part.mimeType ?? '';
    if (mime === 'text/plain' && part.body?.data && text === null) {
      text = decodeBase64Url(part.body.data);
    } else if (mime === 'text/html' && part.body?.data && html === null) {
      html = decodeBase64Url(part.body.data);
    }
    for (const child of part.parts ?? []) {
      walk(child);
    }
  }
  walk(payload);
  return { text, html };
}

function decodeBase64Url(s: string): string {
  // Gmail returns base64url with '-' and '_' instead of '+' and '/'.
  const normalized = s.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function extractEmailAddress(rfc5322: string): string {
  const match = rfc5322.match(/<([^>]+)>/);
  if (match?.[1]) return match[1].trim().toLowerCase();
  return rfc5322.trim().toLowerCase();
}

function parseAddresses(rfc5322: string): string[] {
  if (!rfc5322) return [];
  return rfc5322.split(',').map((s) => extractEmailAddress(s));
}

function parseCursor(cursor: string | null | undefined): number | null {
  if (!cursor) return null;
  const n = Number(cursor);
  return Number.isFinite(n) ? n : null;
}

function cursorOf(unixSeconds: number): string {
  return String(unixSeconds);
}

function toUnixSeconds(d: Date): number {
  return Math.floor(d.getTime() / 1000);
}

function hoursAgo(n: number): Date {
  return new Date(Date.now() - n * 60 * 60 * 1000);
}
