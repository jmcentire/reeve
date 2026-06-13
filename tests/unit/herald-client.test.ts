// Herald client contract test. No network: an injected fetch captures the
// request shapes (Bearer auth, URL, method) and feeds canned responses.
// Mirrors the Telnyx adapter's fetch-injection contract-test pattern.

import { describe, expect, it } from 'vitest';
import { HttpHeraldClient } from '../../src/adapters/herald/client.js';

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function makeFetch(
  responder: (req: CapturedRequest) => Response,
  captured: CapturedRequest[] = [],
): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers: Record<string, string> = {};
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    const entry: CapturedRequest = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers,
    };
    captured.push(entry);
    return responder(entry);
  }) as typeof fetch;
}

describe('HttpHeraldClient.pollMessages', () => {
  it('GETs /endpoints/<ep>/messages with the Bearer api key and parses messages', async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFetch(
      () =>
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                object: 'message',
                message_id: 'msg_1',
                body: '{"id":"evt_1"}',
                headers: { 'Stripe-Signature': 't=1,v1=abc' },
                received_at: 1_700_000_000,
              },
            ],
            has_more: false,
            queue_depth: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      captured,
    );
    const client = new HttpHeraldClient({
      baseUrl: 'https://proxy.herald.tools/',
      apiKey: 'hrl_sk_test',
      fetchImpl: fakeFetch,
    });

    const result = await client.pollMessages('stripe-billing');

    expect(captured).toHaveLength(1);
    const req = captured[0];
    if (!req) throw new Error('no request captured');
    // Trailing slash on baseUrl is trimmed; URL is well-formed.
    expect(req.url).toBe('https://proxy.herald.tools/endpoints/stripe-billing/messages');
    expect(req.method).toBe('GET');
    expect(req.headers.authorization).toBe('Bearer hrl_sk_test');

    expect(result.messages).toHaveLength(1);
    const msg = result.messages[0];
    if (!msg) throw new Error('no message parsed');
    expect(msg.messageId).toBe('msg_1');
    expect(msg.body).toBe('{"id":"evt_1"}');
    // Headers are lowercased by the parser.
    expect(msg.headers['stripe-signature']).toBe('t=1,v1=abc');
  });

  it('throws on a non-2xx poll response with the status in the error', async () => {
    const fakeFetch = makeFetch(() => new Response('nope', { status: 401 }));
    const client = new HttpHeraldClient({
      baseUrl: 'https://proxy.herald.tools',
      apiKey: 'bad',
      fetchImpl: fakeFetch,
    });
    await expect(client.pollMessages('stripe-billing')).rejects.toThrow(/HTTP 401/);
  });
});

describe('HttpHeraldClient.ack', () => {
  it('POSTs /endpoints/<ep>/messages/<id>/ack with the Bearer api key', async () => {
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFetch(() => new Response('', { status: 200 }), captured);
    const client = new HttpHeraldClient({
      baseUrl: 'https://proxy.herald.tools',
      apiKey: 'hrl_sk_test',
      fetchImpl: fakeFetch,
    });

    await client.ack('stripe-billing', 'msg_1');

    const req = captured[0];
    if (!req) throw new Error('no request captured');
    expect(req.url).toBe('https://proxy.herald.tools/endpoints/stripe-billing/messages/msg_1/ack');
    expect(req.method).toBe('POST');
    expect(req.headers.authorization).toBe('Bearer hrl_sk_test');
  });

  it('throws on a non-2xx ack response', async () => {
    const fakeFetch = makeFetch(() => new Response('gone', { status: 404 }));
    const client = new HttpHeraldClient({
      baseUrl: 'https://proxy.herald.tools',
      apiKey: 'hrl_sk_test',
      fetchImpl: fakeFetch,
    });
    await expect(client.ack('stripe-billing', 'msg_x')).rejects.toThrow(/HTTP 404/);
  });
});
