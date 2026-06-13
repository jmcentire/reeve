// Herald webhook-relay HTTP client. Polls the Reeve Herald endpoint for queued
// webhooks and acks processed messages.
//
// API (~/Code/herald/README.md):
//   GET  <base>/endpoints/<endpoint>/messages              Authorization: Bearer <key>
//        -> { object:'list', data:[{ message_id, body, headers?, received_at }],
//             has_more, queue_depth }
//   POST <base>/endpoints/<endpoint>/messages/<id>/ack     Authorization: Bearer <key>
//
// Testable via an injected fetch (the same pattern as the Telnyx adapter).
// depcruise: imports only the platform fetch + the interface (domain-adjacent
// adapter types). No persistence/jobs/web.

import type { HeraldClient, HeraldMessage, PollResult } from './interface.js';

export interface HeraldClientConfig {
  readonly baseUrl: string; // e.g. https://proxy.herald.tools
  readonly apiKey: string; // hrl_sk_*
  // Injectable for tests; defaults to the global fetch.
  readonly fetchImpl?: typeof fetch;
}

export class HttpHeraldClient implements HeraldClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: HeraldClientConfig) {
    // Trim a trailing slash so endpoint joins are clean.
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async pollMessages(endpoint: string): Promise<PollResult> {
    const url = `${this.baseUrl}/endpoints/${encodeURIComponent(endpoint)}/messages`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) {
      const text = await safeText(res);
      throw new Error(`herald poll failed: HTTP ${res.status} ${text}`);
    }
    const json = (await res.json()) as unknown;
    return parsePollResponse(json);
  }

  async ack(endpoint: string, messageId: string): Promise<void> {
    const url = `${this.baseUrl}/endpoints/${encodeURIComponent(endpoint)}/messages/${encodeURIComponent(messageId)}/ack`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) {
      const text = await safeText(res);
      throw new Error(`herald ack failed: HTTP ${res.status} ${text}`);
    }
  }
}

// ─── Response parsing ──────────────────────────────────────────────────────

function parsePollResponse(json: unknown): PollResult {
  if (typeof json !== 'object' || json === null) {
    throw new Error('herald poll: response is not an object');
  }
  const obj = json as Record<string, unknown>;
  const data = Array.isArray(obj.data) ? obj.data : [];
  const messages: HeraldMessage[] = [];
  for (const entry of data) {
    const msg = parseMessage(entry);
    if (msg) messages.push(msg);
  }
  return {
    messages,
    queueDepth: typeof obj.queue_depth === 'number' ? obj.queue_depth : 0,
    hasMore: obj.has_more === true,
  };
}

function parseMessage(entry: unknown): HeraldMessage | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const e = entry as Record<string, unknown>;
  const messageId = e.message_id;
  const body = e.body;
  if (typeof messageId !== 'string' || typeof body !== 'string') return null;
  const headers: Record<string, string> = {};
  if (typeof e.headers === 'object' && e.headers !== null) {
    for (const [k, v] of Object.entries(e.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v;
    }
  }
  return {
    messageId,
    body,
    headers,
    receivedAt: typeof e.received_at === 'number' ? e.received_at : 0,
  };
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}
