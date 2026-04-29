// Per-request structured log line. Captures method, path, status,
// latency, and correlation/tenant identifiers when available. Used
// by Fly's stdout-JSON pipeline (and BetterStack/Sentry log search)
// to reconstruct request flow without operator-side instrumentation.
//
// Correlation id: trusts an inbound `x-correlation-id` header when
// present (clients/proxies that already set one shouldn't get
// shadowed); otherwise generates a UUIDv4 per request. Set on the
// response so the caller can correlate too.
//
// Tenant id: read at log-emit time after the handler runs so we
// pick up auth context populated by sessionMiddleware. Webhook
// routes that include `:tenantId` in the path also surface here.

import { randomUUID } from 'node:crypto';
import type { Context, Next } from 'hono';
import { logger } from '../../observability/logger.js';

const CORRELATION_HEADER = 'x-correlation-id';

// Inbound correlation-id values are echoed in our response header and
// logged on every request. Cap length and restrict charset so a hostile
// client can't (a) bloat every log line with megabyte values, (b)
// inject control characters that break log parsers (Node's HTTP layer
// would reject \r\n in setHeader, but defense-in-depth), or (c) burn
// log-shipping budget. Anything that doesn't match is replaced with a
// fresh UUID.
const MAX_CORRELATION_ID_LENGTH = 128;
const SAFE_CORRELATION_ID = /^[A-Za-z0-9._-]+$/;

declare module 'hono' {
  interface ContextVariableMap {
    correlationId?: string;
  }
}

function acceptableCorrelationId(value: string | undefined): string | null {
  if (!value) return null;
  if (value.length === 0 || value.length > MAX_CORRELATION_ID_LENGTH) return null;
  if (!SAFE_CORRELATION_ID.test(value)) return null;
  return value;
}

export async function requestLogMiddleware(c: Context, next: Next): Promise<void> {
  const startNs = process.hrtime.bigint();
  const inbound = c.req.header(CORRELATION_HEADER);
  const correlationId = acceptableCorrelationId(inbound) ?? randomUUID();
  c.set('correlationId', correlationId);
  c.header(CORRELATION_HEADER, correlationId);

  let errored = false;
  try {
    await next();
  } catch (err) {
    errored = true;
    // Re-throw so onError still produces the response. We just want
    // to record that the request errored before logging.
    logger.error(
      {
        correlation_id: correlationId,
        method: c.req.method,
        path: c.req.path,
        err: err instanceof Error ? err.message : String(err),
      },
      'request handler threw',
    );
    throw err;
  } finally {
    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const status = c.res.status;
    const tenantId = resolveTenantId(c);
    const fields: Record<string, unknown> = {
      correlation_id: correlationId,
      method: c.req.method,
      path: c.req.path,
      status,
      latency_ms: Math.round(latencyMs * 100) / 100,
    };
    if (tenantId) fields.tenant_id = tenantId;
    if (errored) fields.errored = true;

    if (status >= 500 || errored) {
      logger.error(fields, 'request');
    } else if (status >= 400) {
      logger.warn(fields, 'request');
    } else {
      logger.info(fields, 'request');
    }
  }
}

// Tenant id is best-effort. Order:
//   1. auth context populated by sessionMiddleware (operator routes)
//   2. :tenantId path param (webhook routes)
//   3. omit (anonymous routes — login, marketing health probes)
function resolveTenantId(c: Context): string | undefined {
  const auth = c.get('auth');
  if (auth?.tenantId) return auth.tenantId;
  const param = c.req.param('tenantId');
  if (param) return param;
  return undefined;
}

// Convenience for handlers that want to extend their per-request log
// with a child logger pre-bound to the correlation id. Returns the
// base logger when called outside a request.
export function correlationLogger(c: Context): ReturnType<typeof logger.child> {
  const cid = c.get('correlationId');
  return cid ? logger.child({ correlation_id: cid }) : logger.child({});
}
