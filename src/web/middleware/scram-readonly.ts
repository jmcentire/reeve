// Middleware that enforces SCRAM_FORCE_READONLY at the HTTP boundary.
// When the env var was '1' at process start, every mutating request
// (POST/PUT/PATCH/DELETE) returns 503 with a structured body. Reads
// flow normally so operators can still see state while the system is
// frozen.
//
// Per scram ADR-001: the override is BOOT-ONLY. Cached at module
// import in src/observability/scram/client.ts; runtime changes to
// SCRAM_FORCE_READONLY are intentionally ignored.

import type { Context, Next } from 'hono';
import { logger } from '../../observability/logger.js';
import { isScramForceReadonly } from '../../observability/scram/client.js';

const READONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Routes that are still writable even under SCRAM_FORCE_READONLY.
// Health + smoke endpoints must always respond so external monitors
// can see the system is alive but frozen. Auth flows still work so
// operators can log in to investigate.
const ALWAYS_ALLOWED_PREFIXES = ['/health/', '/smoke/', '/login', '/logout'];

export async function scramReadonlyMiddleware(
  c: Context,
  next: Next,
): Promise<Response | undefined> {
  if (!isScramForceReadonly()) {
    await next();
    return undefined;
  }

  const method = c.req.method.toUpperCase();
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

  logger.warn({ method, path, scram_force_readonly: true }, 'scram-readonly.write_refused');
  return c.json(
    {
      error: 'system_readonly',
      message: 'SCRAM_FORCE_READONLY is active. Reeve is in emergency read-only mode.',
      scram_force_readonly: true,
    },
    503,
  );
}
