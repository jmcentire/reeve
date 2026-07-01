// Telnyx adapter contract tests. We don't hit Telnyx's API; we inject a
// fake fetch implementation and assert the request shape, the response
// parsing, and the webhook signature verification path. This is the
// same testability pattern the Stripe importer uses (StripeClientFacade).

import { sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { TelnyxAdapter } from '../../../../src/adapters/telephony/telnyx.js';
import { closeAuthPool } from '../../../../src/persistence/auth-pool.js';
import { getSignet } from '../../../../src/signet/stub.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function makeFetch(
  responder: (req: CapturedRequest) => Response | Promise<Response>,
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
    const captureEntry: CapturedRequest = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers,
      body: typeof init.body === 'string' ? init.body : '',
    };
    captured.push(captureEntry);
    return responder(captureEntry);
  }) as typeof fetch;
}

async function setupTenantWithSenderNumber(senderNumber = '+15555550100') {
  const tenant = await createTestTenant();
  await getSignet().put({
    tenantId: tenant.id,
    vendor: 'telnyx',
    credentialKey: 'sender_number',
    value: senderNumber,
  });
  return tenant;
}

describe('TelnyxAdapter.sendSms', () => {
  it('POSTs to /v2/messages with the bearer token and from/to/text body', async () => {
    const tenant = await setupTenantWithSenderNumber('+15555550100');
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFetch(
      () =>
        new Response(JSON.stringify({ data: { id: 'msg_abc123' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      captured,
    );
    const adapter = new TelnyxAdapter({
      apiKey: 'KEY',
      publicSigningKeyPem: null,
      signet: getSignet(),
      fetchImpl: fakeFetch,
    });

    const result = await adapter.sendSms({
      tenantId: tenant.id,
      to: '+15555550199',
      body: 'Confirming your appointment Tuesday at 2.',
    });

    expect(result).toEqual({ externalId: 'msg_abc123', fromNumber: '+15555550100' });
    expect(captured).toHaveLength(1);
    const req = captured[0];
    if (!req) throw new Error('no captured request');
    expect(req.url).toBe('https://api.telnyx.com/v2/messages');
    expect(req.method).toBe('POST');
    expect(req.headers.authorization).toBe('Bearer KEY');
    expect(req.headers['content-type']).toBe('application/json');
    expect(JSON.parse(req.body)).toEqual({
      from: '+15555550100',
      to: '+15555550199',
      text: 'Confirming your appointment Tuesday at 2.',
    });
  });

  it('sets the Idempotency-Key header when an idempotencyKey is supplied (GAP-F-007)', async () => {
    const tenant = await setupTenantWithSenderNumber('+15555550100');
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFetch(
      () =>
        new Response(JSON.stringify({ data: { id: 'msg_idem' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      captured,
    );
    const adapter = new TelnyxAdapter({
      apiKey: 'KEY',
      publicSigningKeyPem: null,
      signet: getSignet(),
      fetchImpl: fakeFetch,
    });

    await adapter.sendSms({
      tenantId: tenant.id,
      to: '+15555550199',
      body: 'hello',
      idempotencyKey: 'ship:action-123',
    });

    const req = captured[0];
    if (!req) throw new Error('no captured request');
    // Header is captured lowercased by makeFetch.
    expect(req.headers['idempotency-key']).toBe('ship:action-123');
  });

  it('omits the Idempotency-Key header when no key is supplied', async () => {
    const tenant = await setupTenantWithSenderNumber('+15555550100');
    const captured: CapturedRequest[] = [];
    const fakeFetch = makeFetch(
      () =>
        new Response(JSON.stringify({ data: { id: 'msg_no_idem' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      captured,
    );
    const adapter = new TelnyxAdapter({
      apiKey: 'KEY',
      publicSigningKeyPem: null,
      signet: getSignet(),
      fetchImpl: fakeFetch,
    });

    await adapter.sendSms({ tenantId: tenant.id, to: '+15555550199', body: 'hi' });
    const req = captured[0];
    if (!req) throw new Error('no captured request');
    expect(req.headers['idempotency-key']).toBeUndefined();
  });

  it('throws when the tenant has no sender_number in the vault', async () => {
    const tenant = await createTestTenant();
    const adapter = new TelnyxAdapter({
      apiKey: 'KEY',
      publicSigningKeyPem: null,
      signet: getSignet(),
      fetchImpl: makeFetch(() => new Response('', { status: 200 })),
    });
    await expect(
      adapter.sendSms({ tenantId: tenant.id, to: '+15555550199', body: 'x' }),
    ).rejects.toThrow(/no sender_number/);
  });

  it('throws on a non-2xx response with the body text in the error', async () => {
    const tenant = await setupTenantWithSenderNumber();
    const adapter = new TelnyxAdapter({
      apiKey: 'KEY',
      publicSigningKeyPem: null,
      signet: getSignet(),
      fetchImpl: makeFetch(
        () =>
          new Response('{"errors":[{"detail":"to is invalid"}]}', {
            status: 422,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    });
    await expect(adapter.sendSms({ tenantId: tenant.id, to: 'bad', body: 'x' })).rejects.toThrow(
      /HTTP 422.*to is invalid/,
    );
  });

  it('throws when the success response is missing data.id', async () => {
    const tenant = await setupTenantWithSenderNumber();
    const adapter = new TelnyxAdapter({
      apiKey: 'KEY',
      publicSigningKeyPem: null,
      signet: getSignet(),
      fetchImpl: makeFetch(
        () =>
          new Response('{"data":{}}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    });
    await expect(
      adapter.sendSms({ tenantId: tenant.id, to: '+15555550199', body: 'x' }),
    ).rejects.toThrow(/missing data.id/);
  });
});

describe('TelnyxAdapter.parseInboundSms (Ed25519 signature verification)', () => {
  // Build a real Ed25519 keypair once per file. Tests sign a payload
  // with the private half and the adapter verifies with the public half.
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

  function signedHeaders(timestampMs: number, body: string) {
    const tsSeconds = Math.floor(timestampMs / 1000).toString();
    const signed = `${tsSeconds}|${body}`;
    const sig = cryptoSign(null, Buffer.from(signed, 'utf8'), privateKey);
    return {
      'telnyx-signature-ed25519': sig.toString('base64'),
      'telnyx-timestamp': tsSeconds,
    };
  }

  function makeAdapter(opts: { now?: number; pem?: string | null } = {}) {
    return new TelnyxAdapter({
      apiKey: 'unused',
      publicSigningKeyPem: opts.pem === undefined ? publicKeyPem : opts.pem,
      signet: getSignet(),
      nowMs: () => opts.now ?? Date.now(),
    });
  }

  function inboundReceivedBody(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: {
          id: 'msg_inbound_42',
          text: 'hi please confirm tue',
          received_at: '2026-04-29T01:00:00.000Z',
          from: { phone_number: '+15555550199' },
          to: [{ phone_number: '+15555550100' }],
          ...overrides,
        },
      },
    });
  }

  it('parses a verified message.received event into the normalized shape', async () => {
    const now = Date.parse('2026-04-29T01:00:00.000Z');
    const adapter = makeAdapter({ now });
    const body = inboundReceivedBody();
    const result = await adapter.parseInboundSms({
      body,
      headers: signedHeaders(now, body),
    });
    expect(result.kind).toBe('message');
    if (result.kind !== 'message') throw new Error('expected message');
    expect(result.message).toMatchObject({
      externalId: 'msg_inbound_42',
      fromNumber: '+15555550199',
      toNumber: '+15555550100',
      body: 'hi please confirm tue',
    });
  });

  it('rejects requests when the public key is not configured', async () => {
    const adapter = makeAdapter({ pem: null });
    const body = inboundReceivedBody();
    const result = await adapter.parseInboundSms({
      body,
      headers: signedHeaders(Date.now(), body),
    });
    expect(result.kind).toBe('invalid_signature');
  });

  it('rejects requests with a missing signature header', async () => {
    const adapter = makeAdapter();
    const result = await adapter.parseInboundSms({
      body: inboundReceivedBody(),
      headers: { 'telnyx-timestamp': '1714338000' },
    });
    expect(result.kind).toBe('invalid_signature');
  });

  it('rejects requests when the signature is for a different body (tampering)', async () => {
    const now = Date.now();
    const adapter = makeAdapter({ now });
    const headers = signedHeaders(now, inboundReceivedBody());
    const tamperedBody = inboundReceivedBody({ text: 'tampered text' });
    const result = await adapter.parseInboundSms({ body: tamperedBody, headers });
    expect(result.kind).toBe('invalid_signature');
  });

  it('rejects requests outside the 5-minute replay window', async () => {
    const now = Date.parse('2026-04-29T01:00:00.000Z');
    const adapter = makeAdapter({ now });
    const tenMinutesAgo = now - 10 * 60_000;
    const body = inboundReceivedBody();
    const result = await adapter.parseInboundSms({
      body,
      headers: signedHeaders(tenMinutesAgo, body),
    });
    expect(result.kind).toBe('invalid_signature');
  });

  it('returns unsupported_event for delivery-callback event types', async () => {
    const now = Date.now();
    const adapter = makeAdapter({ now });
    const body = JSON.stringify({
      data: {
        event_type: 'message.finalized',
        payload: { id: 'msg_finalized', from: { phone_number: '+1' }, to: [] },
      },
    });
    const result = await adapter.parseInboundSms({
      body,
      headers: signedHeaders(now, body),
    });
    expect(result.kind).toBe('unsupported_event');
    if (result.kind === 'unsupported_event') expect(result.event).toBe('message.finalized');
  });

  it('returns malformed for valid-signature payloads with missing required fields', async () => {
    const now = Date.now();
    const adapter = makeAdapter({ now });
    const body = JSON.stringify({
      data: {
        event_type: 'message.received',
        payload: { id: 'msg_x', text: 'no from' },
      },
    });
    const result = await adapter.parseInboundSms({
      body,
      headers: signedHeaders(now, body),
    });
    expect(result.kind).toBe('malformed');
  });

  it('returns malformed for non-JSON bodies even with a valid signature', async () => {
    const now = Date.now();
    const adapter = makeAdapter({ now });
    const body = 'not json at all';
    const result = await adapter.parseInboundSms({
      body,
      headers: signedHeaders(now, body),
    });
    expect(result.kind).toBe('malformed');
  });
});

describe('TelnyxAdapter.parseInboundVoice (recording duration)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

  function sign(timestampMs: number, body: string): Record<string, string> {
    const tsSeconds = Math.floor(timestampMs / 1000).toString();
    const sig = cryptoSign(null, Buffer.from(`${tsSeconds}|${body}`, 'utf8'), privateKey);
    return {
      'telnyx-signature-ed25519': sig.toString('base64'),
      'telnyx-timestamp': tsSeconds,
    };
  }

  function voiceAdapter(now: number): TelnyxAdapter {
    return new TelnyxAdapter({
      apiKey: 'unused',
      publicSigningKeyPem: publicKeyPem,
      signet: getSignet(),
      nowMs: () => now,
    });
  }

  function recordingSavedBody(payload: Record<string, unknown>): string {
    return JSON.stringify({
      data: {
        event_type: 'call.recording.saved',
        payload: {
          call_session_id: 'call-sess-1',
          recording_id: 'rec-1',
          recording_urls: { mp3: 'https://telnyx.example/rec-1.mp3' },
          ...payload,
        },
      },
    });
  }

  it('derives a nonzero duration from the recording start/end span', async () => {
    const now = Date.parse('2026-05-01T00:05:00.000Z');
    const body = recordingSavedBody({
      recording_started_at: '2026-05-01T00:00:00.000Z',
      recording_ended_at: '2026-05-01T00:00:42.000Z',
    });
    const result = await voiceAdapter(now).parseInboundVoice({ body, headers: sign(now, body) });
    expect(result.kind).toBe('event');
    if (result.kind !== 'event') throw new Error('expected event');
    if (result.event.kind !== 'recording_saved') throw new Error('expected recording_saved');
    expect(result.event.durationSeconds).toBe(42);
  });

  it('prefers an explicit duration_millis field when Telnyx supplies one', async () => {
    const now = Date.parse('2026-05-01T00:05:00.000Z');
    const body = recordingSavedBody({ duration_millis: 90_500 });
    const result = await voiceAdapter(now).parseInboundVoice({ body, headers: sign(now, body) });
    if (result.kind !== 'event') throw new Error('expected event');
    if (result.event.kind !== 'recording_saved') throw new Error('expected recording_saved');
    expect(result.event.durationSeconds).toBe(91); // 90_500ms rounds to 91s
  });

  it('falls back to 0 when neither a span nor a duration field is present', async () => {
    const now = Date.parse('2026-05-01T00:05:00.000Z');
    const body = recordingSavedBody({});
    const result = await voiceAdapter(now).parseInboundVoice({ body, headers: sign(now, body) });
    if (result.kind !== 'event') throw new Error('expected event');
    if (result.event.kind !== 'recording_saved') throw new Error('expected recording_saved');
    expect(result.event.durationSeconds).toBe(0);
  });
});
