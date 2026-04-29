// Telnyx inbound webhook route. The Messaging Profile in Telnyx is
// configured (per-tenant, by ops/scripts/provision-tenant.sh in 3e) to
// POST inbound events to /webhooks/telnyx/:tenantId/sms. The tenant id
// is in the path because Telnyx's webhook URL is per-number and
// per-tenant, so we don't need a phone→tenant lookup table at
// dispatch time.
//
// Security model:
//   - Ed25519 signature verification (platform-wide public key) keeps
//     out forged traffic. An attacker with the URL but not the private
//     key cannot post a valid event.
//   - The tenant id in the path is *routing only*. The signature does
//     not bind to a specific tenant; that's intentional, because the
//     platform Messaging Profile signs every inbound event with the
//     same key. Forging a tenant-mismatched body still fails the
//     downstream insertInboundSms — the customer doesn't exist in the
//     wrong tenant — and even when it did, RLS would isolate it.
//
// Route returns:
//   - 200 on success or duplicate (idempotent webhook retries are fine)
//   - 400 on malformed body
//   - 401 on signature failure (and we log just enough to debug; do
//     NOT log the body, which is signed-but-untrusted content)
//   - 404 when the tenant id in the path doesn't exist
//   - 503 when downstream persistence fails (Telnyx will retry)

import { Hono } from 'hono';
import type { Telephony } from '../../adapters/telephony/interface.js';
import { tenantId as toTenantId } from '../../domain/types.js';
import { ingestInboundSms } from '../../jobs/inbound-sms.js';
import {
  type VoicemailGreetingProvider,
  ingestCallInitiated,
  ingestRecordingSaved,
  ingestTranscriptionSaved,
} from '../../jobs/inbound-voice.js';
import { logger } from '../../observability/logger.js';
import { getAuthPool } from '../../persistence/auth-pool.js';
import type { ObjectStorage } from '../../storage/r2.js';

export interface TelnyxWebhookRoutesArgs {
  readonly adapter: Telephony;
  // Voice surface dependencies. Optional — when missing, the voice route
  // returns 503 (Telnyx will retry until storage is wired). This lets
  // environments boot without the R2 credentials in v0 dev.
  readonly storage?: ObjectStorage;
  readonly greetingProvider?: VoicemailGreetingProvider;
}

export function telnyxWebhookRoutes(args: TelnyxWebhookRoutesArgs): Hono {
  const app = new Hono();

  app.post('/webhooks/telnyx/:tenantId/sms', async (c) => {
    const rawTenantId = c.req.param('tenantId');
    if (!isUuid(rawTenantId)) {
      return c.json({ error: 'invalid tenant id' }, 400);
    }
    const tenantId = toTenantId(rawTenantId);

    // Confirm the tenant exists via an auth-pool (RLS-bypassing) query.
    // We don't yet have a tenant context to enter, and we don't want to
    // call ingestInboundSms with a fabricated id that survives only
    // because RLS swallows the mismatch.
    const tenantExists = await tenantExistsById(rawTenantId);
    if (!tenantExists) {
      return c.json({ error: 'tenant not found' }, 404);
    }

    let body: string;
    try {
      body = await c.req.text();
    } catch (err) {
      logger.warn({ err: errorMessage(err) }, 'telnyx webhook: failed to read body');
      return c.json({ error: 'bad request' }, 400);
    }

    const headers = collectHeaders(c.req.raw.headers);
    const parsed = await args.adapter.parseInboundSms({ body, headers });

    if (parsed.kind === 'invalid_signature') {
      logger.warn({ tenantId: rawTenantId }, 'telnyx webhook: invalid signature');
      return c.json({ error: 'invalid signature' }, 401);
    }
    if (parsed.kind === 'malformed') {
      logger.warn({ tenantId: rawTenantId }, 'telnyx webhook: malformed payload');
      return c.json({ error: 'malformed payload' }, 400);
    }
    if (parsed.kind === 'unsupported_event') {
      // Delivery callbacks etc. — silently acknowledge so Telnyx stops
      // retrying. We may handle them in 3c when delivery-status
      // reconciliation lands.
      logger.debug(
        { tenantId: rawTenantId, event: parsed.event },
        'telnyx webhook: unsupported event, acknowledged',
      );
      return c.json({ ok: true, ignored: parsed.event }, 200);
    }

    try {
      const result = await ingestInboundSms({
        tenantId,
        vendor: args.adapter.vendor,
        message: parsed.message,
      });
      if (result.kind === 'duplicate') {
        return c.json({ ok: true, duplicate: true }, 200);
      }
      return c.json(
        {
          ok: true,
          messageId: result.message.id,
          customerCreated: result.customerCreated,
        },
        200,
      );
    } catch (err) {
      logger.error(
        { tenantId: rawTenantId, err: errorMessage(err) },
        'telnyx webhook: ingest failed',
      );
      return c.json({ error: 'ingest failed' }, 503);
    }
  });

  // Voice webhook. Telnyx delivers three event types here for the
  // voicemail flow: call.initiated → call.recording.saved →
  // call.transcription. The route dispatches each to the matching
  // ingest function in inbound-voice.ts.
  app.post('/webhooks/telnyx/:tenantId/voice', async (c) => {
    const rawTenantId = c.req.param('tenantId');
    if (!isUuid(rawTenantId)) return c.json({ error: 'invalid tenant id' }, 400);
    const tenantId = toTenantId(rawTenantId);
    if (!(await tenantExistsById(rawTenantId))) {
      return c.json({ error: 'tenant not found' }, 404);
    }

    if (!args.storage || !args.greetingProvider) {
      logger.warn(
        { tenantId: rawTenantId },
        'telnyx voice webhook: 503 — storage or greetingProvider not configured',
      );
      return c.json({ error: 'voice path not configured' }, 503);
    }

    let body: string;
    try {
      body = await c.req.text();
    } catch (err) {
      logger.warn({ err: errorMessage(err) }, 'telnyx voice webhook: failed to read body');
      return c.json({ error: 'bad request' }, 400);
    }
    const headers = collectHeaders(c.req.raw.headers);

    const parsed = await args.adapter.parseInboundVoice({ body, headers });
    if (parsed.kind === 'invalid_signature') return c.json({ error: 'invalid signature' }, 401);
    if (parsed.kind === 'malformed') return c.json({ error: 'malformed payload' }, 400);
    if (parsed.kind === 'unsupported_event') {
      // call.answered, call.hangup, etc. — we don't model them in v0
      // but ack 200 so Telnyx stops retrying.
      return c.json({ ok: true, ignored: parsed.event }, 200);
    }

    try {
      switch (parsed.event.kind) {
        case 'call_initiated': {
          const result = await ingestCallInitiated({
            tenantId,
            adapter: args.adapter,
            greetingProvider: args.greetingProvider,
            event: parsed.event,
          });
          return c.json({ ok: true, kind: result.kind }, 200);
        }
        case 'recording_saved': {
          const result = await ingestRecordingSaved({
            tenantId,
            adapter: args.adapter,
            storage: args.storage,
            event: parsed.event,
          });
          return c.json({ ok: true, kind: result.kind }, 200);
        }
        case 'transcription_saved': {
          const result = await ingestTranscriptionSaved({
            tenantId,
            adapter: args.adapter,
            event: parsed.event,
          });
          return c.json({ ok: true, kind: result.kind }, 200);
        }
      }
    } catch (err) {
      logger.error(
        { tenantId: rawTenantId, err: errorMessage(err) },
        'telnyx voice webhook: ingest failed',
      );
      return c.json({ error: 'ingest failed' }, 503);
    }
  });

  return app;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

async function tenantExistsById(id: string): Promise<boolean> {
  const result = await getAuthPool().query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM tenants WHERE id = $1) AS exists',
    [id],
  );
  return result.rows[0]?.exists === true;
}

function collectHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
