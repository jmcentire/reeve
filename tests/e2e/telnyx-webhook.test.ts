// End-to-end Telnyx webhook flow. Real Postgres + the production Hono
// app, with a real Ed25519 keypair signing the body. We exercise:
//   - happy path: signed body with message.received → 200, message in DB
//   - signature failure → 401 with no DB write
//   - unsupported event types → 200 (Telnyx stops retrying)
//   - tenant id in the URL path is unknown → 404
//   - replay of the same external_id → 200 + duplicate flag, no second row
//
// We DO NOT use the in-memory adapter for these tests — the whole point
// is to confirm the production verification path is wired correctly
// through the route. The shared keypair is generated per file.

import { sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TelnyxAdapter } from '../../src/adapters/telephony/telnyx.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { withTenant } from '../../src/persistence/tenant-context.js';
import { getSignet } from '../../src/signet/stub.js';
import { buildApp } from '../../src/web/server.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../integration/_helpers/db-test-fixtures.js';

registerTestHooks();

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();

let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  app = buildApp({
    secureCookies: false,
    telephony: new TelnyxAdapter({
      apiKey: 'unused-in-this-test',
      publicSigningKeyPem: publicKeyPem,
      signet: getSignet(),
    }),
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

function signedHeaders(timestampMs: number, body: string): Record<string, string> {
  const tsSeconds = Math.floor(timestampMs / 1000).toString();
  const signed = `${tsSeconds}|${body}`;
  const sig = cryptoSign(null, Buffer.from(signed, 'utf8'), privateKey);
  return {
    'telnyx-signature-ed25519': sig.toString('base64'),
    'telnyx-timestamp': tsSeconds,
    'content-type': 'application/json',
  };
}

function inboundReceivedBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      event_type: 'message.received',
      payload: {
        id: `msg_${Math.random().toString(36).slice(2, 10)}`,
        text: 'hi can you come Tuesday',
        received_at: '2026-04-29T01:00:00.000Z',
        from: { phone_number: '+15555550199' },
        to: [{ phone_number: '+15555550100' }],
        ...overrides,
      },
    },
  });
}

async function postWebhook(tenantId: string, body: string, headers: Record<string, string>) {
  return app.request(`/webhooks/telnyx/${tenantId}/sms`, {
    method: 'POST',
    body,
    headers,
  });
}

describe('telnyx inbound webhook', () => {
  it('verified message.received body lands in the database', async () => {
    const tenant = await createTestTenant();
    const body = inboundReceivedBody();
    const headers = signedHeaders(Date.now(), body);

    const res = await postWebhook(tenant.id, body, headers);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
    expect(json.messageId).toEqual(expect.any(String));

    const count = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM messages WHERE direction = 'inbound' AND channel = 'sms'",
      );
      return Number(r.rows[0]?.count ?? '0');
    });
    expect(count).toBe(1);
  });

  it('returns 401 on a tampered body without writing anything', async () => {
    const tenant = await createTestTenant();
    const original = inboundReceivedBody();
    const headers = signedHeaders(Date.now(), original);
    const tampered = inboundReceivedBody({ text: 'evil tampered text' });

    const res = await postWebhook(tenant.id, tampered, headers);
    expect(res.status).toBe(401);

    const count = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM messages WHERE channel = 'sms'",
      );
      return Number(r.rows[0]?.count ?? '0');
    });
    expect(count).toBe(0);
  });

  it('200 on unsupported event types (delivery callbacks etc.) so Telnyx stops retrying', async () => {
    const tenant = await createTestTenant();
    const body = JSON.stringify({
      data: {
        event_type: 'message.finalized',
        payload: { id: 'msg_x', from: { phone_number: '+1' }, to: [] },
      },
    });
    const res = await postWebhook(tenant.id, body, signedHeaders(Date.now(), body));
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ignored).toBe('message.finalized');
  });

  it('returns 404 when the tenant id in the path is unknown', async () => {
    const unknownTenant = '00000000-0000-0000-0000-000000000000';
    const body = inboundReceivedBody();
    const res = await postWebhook(unknownTenant, body, signedHeaders(Date.now(), body));
    expect(res.status).toBe(404);
  });

  it('returns 400 when the path tenant id is not a UUID', async () => {
    const body = inboundReceivedBody();
    const res = await postWebhook('not-a-uuid', body, signedHeaders(Date.now(), body));
    expect(res.status).toBe(400);
  });

  it('a webhook retry of the same external_id produces 200 + duplicate flag, no second row', async () => {
    const tenant = await createTestTenant();
    const body = inboundReceivedBody({ id: 'msg_retry_dup' });
    const headers = signedHeaders(Date.now(), body);

    const first = await postWebhook(tenant.id, body, headers);
    expect(first.status).toBe(200);

    const second = await postWebhook(tenant.id, body, headers);
    expect(second.status).toBe(200);
    const json = (await second.json()) as Record<string, unknown>;
    expect(json.duplicate).toBe(true);

    const count = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM messages
          WHERE external_vendor = 'telnyx' AND external_id = 'msg_retry_dup'`,
      );
      return Number(r.rows[0]?.count ?? '0');
    });
    expect(count).toBe(1);
  });
});
