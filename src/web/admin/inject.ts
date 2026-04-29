// Alert-injection harness. Lets a pre-launch operator deliberately
// trip P1 conditions to verify the pager wiring (BetterStack +
// PagerDuty/Pushover). The routes only register when
// ADMIN_INJECT_TOKEN is set, so dev/test/prod-without-the-flag stay
// clean. After successful pager rehearsal, unset the token in prod
// to remove the routes entirely.
//
// Mechanism: each inject flips an in-memory flag with an auto-expiry.
// Other parts of the app (so far: /health/ready) consult
// `isInjectedFailure(kind)` and behave as if the dependency were
// genuinely failing. Process restart clears all flags — Fly's
// "machine restart" is the implicit failsafe.
//
// What's injectable today:
//   health.db_unreachable — /health/ready returns 503
//
// What's deliberately NOT here:
//   - DB connection-error inject: flipping AUTH_DATABASE_URL on Fly
//     and restarting the machine is the realistic test, not a
//     synthetic exception inside the auth pool.
//   - Webhook 5xx inject: sending a truly malformed body is more
//     useful than a process-internal flag, because it exercises
//     vendor retry behavior alongside the alert.

import { type Context, Hono } from 'hono';
import { logger } from '../../observability/logger.js';

export type InjectKind = 'health.db_unreachable';

const VALID_KINDS: readonly InjectKind[] = ['health.db_unreachable'];

interface InjectState {
  expiresAt: number;
}

const state = new Map<InjectKind, InjectState>();

const MAX_DURATION_SECONDS = 600; // 10 minutes; long enough for a 5-minute alert window with margin
const DEFAULT_DURATION_SECONDS = 180;

export function isInjectedFailure(kind: InjectKind): boolean {
  const entry = state.get(kind);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    state.delete(kind);
    return false;
  }
  return true;
}

interface ActiveInject {
  readonly kind: InjectKind;
  readonly remainingSeconds: number;
}

function listActiveInjects(): readonly ActiveInject[] {
  const now = Date.now();
  const out: ActiveInject[] = [];
  for (const [kind, entry] of state.entries()) {
    if (now > entry.expiresAt) {
      state.delete(kind);
      continue;
    }
    out.push({
      kind,
      remainingSeconds: Math.ceil((entry.expiresAt - now) / 1000),
    });
  }
  return out;
}

export interface AdminInjectRoutesArgs {
  readonly token: string;
}

export function adminInjectRoutes(args: AdminInjectRoutesArgs): Hono {
  const app = new Hono();

  // Bearer-token gate. Constant-time-ish comparison via length check
  // followed by full-string compare; tokens are ≥16 chars per the env
  // schema so timing attacks against the prefix cost more than the
  // attacker gains.
  app.use('/admin/inject/*', async (c, next) => {
    const auth = c.req.header('authorization');
    const expected = `Bearer ${args.token}`;
    if (!auth || auth.length !== expected.length || auth !== expected) {
      c.status(401);
      return c.json({ error: 'unauthorized' });
    }
    await next();
    return;
  });

  app.get('/admin/inject/status', (c) => c.json({ active: listActiveInjects() }));

  app.post('/admin/inject/:kind', async (c) => {
    const kind = c.req.param('kind') as InjectKind;
    if (!VALID_KINDS.includes(kind)) {
      return c.json({ error: 'unknown inject kind', kind, valid: VALID_KINDS }, 400);
    }
    const body = await readBody(c);
    const requested = readNumber(body.duration_seconds) ?? DEFAULT_DURATION_SECONDS;
    if (requested <= 0 || requested > MAX_DURATION_SECONDS) {
      return c.json({ error: 'duration out of range', min: 1, max: MAX_DURATION_SECONDS }, 400);
    }
    const expiresAt = Date.now() + requested * 1000;
    state.set(kind, { expiresAt });
    logger.warn(
      { kind, duration_seconds: requested },
      'admin inject: failure injected — pager rehearsal in progress',
    );
    return c.json({ ok: true, kind, expires_at: new Date(expiresAt).toISOString() });
  });

  app.delete('/admin/inject/:kind', (c) => {
    const kind = c.req.param('kind') as InjectKind;
    if (!VALID_KINDS.includes(kind)) {
      return c.json({ error: 'unknown inject kind', kind }, 400);
    }
    const had = state.delete(kind);
    if (had) {
      logger.warn({ kind }, 'admin inject: failure cleared');
    }
    return c.json({ ok: true, cleared: had });
  });

  return app;
}

async function readBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const text = await c.req.text();
    if (!text) return {};
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
