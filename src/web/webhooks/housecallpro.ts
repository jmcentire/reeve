// Housecall Pro webhook handler. HCP signs the request body with
// HMAC-SHA256 using the per-app signing secret the operator set on
// /operator/integrations/housecallpro. Reeve verifies the signature
// before parsing.
//
// Incoming events update fsm_jobs.last_status and emit an
// `fsm.job_updated` event into the audit chain so customer-facing
// agents (receptionist) can answer "is the tech on the way?" by
// reading the events table instead of round-tripping HCP.

import { type Context, Hono } from 'hono';
// GAP-F-010 web↛adapters boundary: the webhook depends on the FsmProvider
// INTERFACE (type only), not the concrete HousecallProAdapter. The real
// adapter is constructed at the composition root (src/web/server.ts) and
// injected via options.webhookParser. Only parseWebhook is needed here.
import type { FsmProvider } from '../../adapters/fsm/interface.js';
import type { TenantId } from '../../domain/types.js';
import { tenantId as toTenantId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import { appendEvent } from '../../persistence/events.js';
import type { FsmProviderName } from '../../persistence/fsm.js';
import { findFsmJobByVendorId, getFsmConnection, linkJobToFsm } from '../../persistence/fsm.js';
import type { SignetClient } from '../../signet/interface.js';

// Just the webhook-verify+parse slice of an FsmProvider — all this handler
// uses. The composition root passes its HousecallProAdapter (which
// satisfies FsmProvider); tests pass a stub.
export type FsmWebhookParser = Pick<FsmProvider, 'parseWebhook'>;

export interface HousecallProWebhookOptions {
  readonly signet: SignetClient;
  // The HMAC-verify + parse implementation. Injected so the web layer
  // never imports the concrete adapter VALUE (GAP-F-010).
  readonly webhookParser: FsmWebhookParser;
  // Resolves the tenant from the inbound webhook. HCP webhooks don't
  // include Reeve's tenant_id natively; the operator sets a per-tenant
  // `webhook_id` query param when configuring HCP, and Reeve looks it
  // up via fsm_connections. For v0 we accept the tenant_id directly
  // in the URL — operators paste a unique URL into HCP per tenant.
  readonly tenantFromRequest?: (c: Context) => Promise<TenantId | null>;
}

export function housecallProWebhookRoutes(opts: HousecallProWebhookOptions): Hono {
  const app = new Hono();

  // /webhooks/housecallpro/:tenant_id — operators paste this URL per-tenant
  // into their HCP dashboard. The tenant id IS the routing key.
  app.post('/webhooks/housecallpro/:tenant_id', async (c) => {
    const t = c.req.param('tenant_id');
    let tenantId: TenantId;
    try {
      tenantId = toTenantId(t);
    } catch {
      return c.json({ error: 'invalid tenant_id' }, 400);
    }

    const conn = await getFsmConnection(tenantId);
    if (!conn || conn.fsmProvider !== 'housecallpro' || !conn.active) {
      logger.warn({ tenantId, route: 'webhooks.housecallpro' }, 'webhook.no_active_connection');
      return c.json({ error: 'no active housecallpro connection' }, 404);
    }

    const cred = await opts.signet.get(tenantId, 'housecallpro', 'webhook_secret');
    if (!cred) {
      logger.warn({ tenantId }, 'webhook.no_signing_secret');
      return c.json({ error: 'webhook secret not configured' }, 412);
    }

    const rawBody = await c.req.text();
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const event = opts.webhookParser.parseWebhook({
      rawBody,
      headers,
      signingSecret: cred.value,
    });
    if (!event) {
      logger.warn({ tenantId }, 'webhook.signature_invalid_or_unknown_kind');
      return c.json({ error: 'signature invalid or unknown kind' }, 401);
    }

    // Persist the correlation update.
    if (event.fsmJobId) {
      const existing = await findFsmJobByVendorId(tenantId, {
        fsmProvider: 'housecallpro',
        fsmJobId: event.fsmJobId,
      });
      const lastStatus = (event.payload as { work_status?: string })?.work_status ?? null;
      await linkJobToFsm(tenantId, {
        reeveBookingId: existing?.reeveBookingId ?? null,
        fsmProvider: 'housecallpro',
        fsmJobId: event.fsmJobId,
        syncStatus: 'synced',
        ...(lastStatus !== null ? { lastStatus } : {}),
      });

      // Audit-chain event so receptionist + analyst can read job
      // status via projections instead of hitting HCP per request.
      try {
        await appendEvent(tenantId, {
          eventType: 'fsm.job_updated',
          actor: `housecallpro:${event.kind}`,
          ...(existing?.reeveBookingId ? { correlationId: existing.reeveBookingId } : {}),
          payload: {
            fsm_provider: 'housecallpro' as FsmProviderName,
            fsm_event_kind: event.kind,
            fsm_job_id: event.fsmJobId,
            fsm_status: lastStatus,
            ...event.payload,
          },
        });
      } catch (err) {
        logger.error(
          {
            tenantId,
            fsmJobId: event.fsmJobId,
            err: err instanceof Error ? err.message : String(err),
          },
          'webhook.event_emit_failed',
        );
        // Don't 500 — the correlation row is updated; event emit is
        // best-effort observability. Vendor will retry on 5xx.
      }
    }

    return c.json({ accepted: true });
  });

  return app;
}
