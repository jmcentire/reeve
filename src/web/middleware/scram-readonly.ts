// Middleware that enforces emergency read-only at the HTTP boundary.
// A mutating request (POST/PUT/PATCH/DELETE) returns 503 with a
// structured body when EITHER trigger is active:
//
//   1. SCRAM_FORCE_READONLY=1 — the boot-time override (operator flips
//      it and redeploys to recover from a bad release). Per scram
//      ADR-001 this is BOOT-ONLY: cached at module import in
//      src/observability/scram/client.ts; runtime env changes ignored.
//
//   2. GAP-F-008 — the degraded-mode state machine reports
//      'emergency-readonly' (pg unreachable / global readonly), or its
//      aggregator singleton is STALE (the safety machine may be blind).
//      This trigger needs NO redeploy: the moment the aggregator writes
//      emergency-readonly (e.g. on a detected pg/Signet outage), the
//      next mutating request flips to 503. Reads still flow so operators
//      can see state while the system is frozen.
//
// Reads (GET/HEAD/OPTIONS) and the always-allowed prefixes flow under
// both triggers.

import type { Context, Next } from 'hono';
import { logger } from '../../observability/logger.js';
import { isScramForceReadonly } from '../../observability/scram/client.js';
import { getSystemMode } from '../../observability/stack-health/index.js';

const READONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Routes that are still writable even under emergency read-only.
// Health + smoke endpoints must always respond so external monitors
// can see the system is alive but frozen. Auth flows still work so
// operators can log in to investigate.
const ALWAYS_ALLOWED_PREFIXES = ['/health/', '/smoke/', '/login', '/logout'];

// GAP-F-008: read the degraded-mode singleton and decide whether the
// detected stack state forces read-only. emergency-readonly is the
// explicit signal; a stale aggregator (singleton older than the
// staleness threshold, or missing entirely) fails closed — we can't
// confirm the stack is healthy, so we refuse writes. A read failure on
// the singleton itself ALSO fails closed: if we can't reach the system
// mode, the DB is likely the problem and writes shouldn't proceed.
async function detectedReadonly(): Promise<{ readonly: boolean; reason: string }> {
  try {
    const mode = await getSystemMode();
    if (mode.mode === 'emergency-readonly') {
      return { readonly: true, reason: 'system_mode:emergency-readonly' };
    }
    if (mode.stale) {
      return { readonly: true, reason: 'system_mode:stale' };
    }
    return { readonly: false, reason: '' };
  } catch (err) {
    logger.warn(
      { error: err instanceof Error ? err.message : String(err) },
      'scram-readonly.system_mode_read_failed_failing_closed',
    );
    return { readonly: true, reason: 'system_mode:read_failed' };
  }
}

export async function scramReadonlyMiddleware(
  c: Context,
  next: Next,
): Promise<Response | undefined> {
  const method = c.req.method.toUpperCase();
  // Reads always flow — under either trigger. Skip the system_mode read
  // entirely so GETs never pay for a singleton query.
  if (READONLY_METHODS.has(method)) {
    await next();
    return undefined;
  }

  const path = c.req.path;
  for (const prefix of ALWAYS_ALLOWED_PREFIXES) {
    if (path.startsWith(prefix)) {
      await next();
      return undefined;
    }
  }

  // Trigger 1: boot-time override (cheap, no I/O). Trigger 2: detected
  // degraded mode (one indexed singleton SELECT, only on mutating,
  // non-allowlisted routes).
  const bootReadonly = isScramForceReadonly();
  const detected = bootReadonly ? { readonly: false, reason: '' } : await detectedReadonly();

  if (!bootReadonly && !detected.readonly) {
    await next();
    return undefined;
  }

  const reason = bootReadonly ? 'scram_force_readonly' : detected.reason;
  logger.warn(
    { method, path, scram_force_readonly: bootReadonly, readonly_reason: reason },
    'scram-readonly.write_refused',
  );
  return c.json(
    {
      error: 'system_readonly',
      message: bootReadonly
        ? 'SCRAM_FORCE_READONLY is active. Reeve is in emergency read-only mode.'
        : 'Reeve is in emergency read-only mode (degraded stack detected).',
      scram_force_readonly: bootReadonly,
      readonly_reason: reason,
    },
    503,
  );
}
