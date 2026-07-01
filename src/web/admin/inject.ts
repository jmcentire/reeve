// Alert-injection harness. Lets a pre-launch operator deliberately
// trip P1 conditions to verify the pager wiring (BetterStack +
// PagerDuty/Pushover). The routes only register when
// ADMIN_INJECT_TOKEN is set AND NODE_ENV !== 'production'.
//
// We refuse to register against production regardless of token state
// — rehearsal happens against staging, period. The env validator
// (check-prod-env.ts) also fails when ADMIN_INJECT_TOKEN is set in
// prod, so a misconfigured deploy is caught before machines come up.
//
// Mechanism: each inject flips an in-memory flag with an auto-expiry.
// Other parts of the app (so far: /health/ready) consult
// `isInjectedFailure(kind)` and behave as if the dependency were
// genuinely failing. Process restart clears all flags — Fly's
// "machine restart" is the implicit failsafe.
//
// Cumulative cap: the same kind cannot be active for more than
// MAX_CUMULATIVE_SECONDS in any rolling 24-hour window. Stops a
// token holder (or a leaked token) from chaining injects to keep
// /health/ready 503 indefinitely.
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
//
// Audit posture: every set/clear logs at WARN level with the kind
// and duration. The structured-log line is the audit record. We do
// NOT emit to the events table because the events table is
// tenant-scoped and inject is a platform action; a synthetic
// platform tenant would add more complexity than the rehearsal
// scenario justifies.

import { timingSafeEqual } from 'node:crypto';
import { type Context, Hono } from 'hono';
import { logger } from '../../observability/logger.js';

export type InjectKind = 'health.db_unreachable';

const VALID_KINDS: readonly InjectKind[] = ['health.db_unreachable'];

interface InjectState {
  readonly expiresAt: number;
}

const state = new Map<InjectKind, InjectState>();

// Per-kind running total of active inject seconds in the last 24h.
// Cleared lazily when a query observes the window has rolled over.
interface CumulativeWindow {
  totalSeconds: number;
  windowStart: number; // epoch ms
}
const cumulative = new Map<InjectKind, CumulativeWindow>();

const MAX_DURATION_SECONDS = 600; // 10 min — long enough for a 5-min alert window with margin
const MAX_CUMULATIVE_SECONDS = 1800; // 30 min total per 24h window
const CUMULATIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DURATION_SECONDS = 180;
const MIN_TOKEN_LENGTH = 16; // env.ts enforces; this is defense-in-depth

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
  // Snapshot entries so the lazy-delete-on-iterate isn't load-bearing
  // on Map's iteration semantics.
  for (const [kind, entry] of [...state.entries()]) {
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

function isInjectKind(value: string | undefined): value is InjectKind {
  return value !== undefined && (VALID_KINDS as readonly string[]).includes(value);
}

function constantTimeStringEq(a: string, b: string): boolean {
  // crypto.timingSafeEqual requires equal *byte* lengths (RangeError
  // otherwise). Comparing string .length first is wrong because
  // String.length counts UTF-16 code units; UTF-8 encoding can
  // expand non-ASCII into multi-byte sequences. Encode to Buffer
  // first, then byte-length-check.
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// Update the cumulative-seconds window for a kind and return whether
// adding `seconds` would exceed the cap. Resets the window if it has
// rolled over.
function wouldExceedCumulativeCap(kind: InjectKind, seconds: number): boolean {
  const now = Date.now();
  let entry = cumulative.get(kind);
  if (!entry || now - entry.windowStart > CUMULATIVE_WINDOW_MS) {
    entry = { totalSeconds: 0, windowStart: now };
    cumulative.set(kind, entry);
  }
  return entry.totalSeconds + seconds > MAX_CUMULATIVE_SECONDS;
}

function recordCumulative(kind: InjectKind, seconds: number): void {
  const entry = cumulative.get(kind);
  if (entry) entry.totalSeconds += seconds;
}

export interface AdminInjectRoutesArgs {
  readonly token: string;
}

export function adminInjectRoutes(args: AdminInjectRoutesArgs): Hono {
  if (args.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`admin inject token must be at least ${MIN_TOKEN_LENGTH} characters`);
  }

  const app = new Hono();
  const expectedAuth = `Bearer ${args.token}`;

  // Bearer-token gate. Constant-time string compare via
  // crypto.timingSafeEqual — same length-check first, then byte-wise
  // equality without short-circuit so a remote attacker can't extract
  // the token byte-by-byte from response timing.
  app.use('/admin/inject/*', async (c, next) => {
    const auth = c.req.header('authorization');
    if (!auth || !constantTimeStringEq(auth, expectedAuth)) {
      c.status(401);
      return c.json({ error: 'unauthorized' });
    }
    await next();
    return;
  });

  app.get('/admin/inject/status', (c) => c.json({ active: listActiveInjects() }));

  app.post('/admin/inject/:kind', async (c) => {
    const raw = c.req.param('kind');
    if (!isInjectKind(raw)) {
      return c.json({ error: 'unknown inject kind', kind: raw, valid: VALID_KINDS }, 400);
    }
    const kind: InjectKind = raw;
    const parsed = await readBody(c);
    if (!parsed.ok) {
      return c.json({ error: 'request body must be a JSON object' }, 400);
    }
    const requested = readNumber(parsed.body.duration_seconds) ?? DEFAULT_DURATION_SECONDS;
    if (requested <= 0 || requested > MAX_DURATION_SECONDS) {
      return c.json({ error: 'duration out of range', min: 1, max: MAX_DURATION_SECONDS }, 400);
    }
    if (wouldExceedCumulativeCap(kind, requested)) {
      logger.warn({ kind, requested }, 'admin inject: cumulative cap would be exceeded — refusing');
      return c.json(
        { error: 'cumulative cap exceeded', maxSecondsPerDay: MAX_CUMULATIVE_SECONDS },
        429,
      );
    }
    const expiresAt = Date.now() + requested * 1000;
    state.set(kind, { expiresAt });
    recordCumulative(kind, requested);
    logger.warn(
      { kind, duration_seconds: requested },
      'admin inject: failure injected — pager rehearsal in progress',
    );
    return c.json({ ok: true, kind, expires_at: new Date(expiresAt).toISOString() });
  });

  app.delete('/admin/inject/:kind', (c) => {
    const raw = c.req.param('kind');
    if (!isInjectKind(raw)) {
      return c.json({ error: 'unknown inject kind', kind: raw }, 400);
    }
    const kind: InjectKind = raw;
    const had = state.delete(kind);
    if (had) {
      logger.warn({ kind }, 'admin inject: failure cleared');
    }
    return c.json({ ok: true, cleared: had });
  });

  return app;
}

type ParsedBody =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false };

async function readBody(c: Context): Promise<ParsedBody> {
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false };
  }
  // An omitted body is valid — the inject falls back to
  // DEFAULT_DURATION_SECONDS. Treat that as an empty object.
  if (text.trim().length === 0) return { ok: true, body: {} };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  // JSON `null`, arrays, and primitives are not usable as a body
  // object. Reading `duration_seconds` off `null` used to throw a
  // TypeError and surface as a 500; reject those as a 400 instead.
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false };
  }
  return { ok: true, body: value as Record<string, unknown> };
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
