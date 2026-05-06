// emitToBaton — sim-corrected design. Fast-path sync emit. Manifest is
// the LAZY WAL: only persisted when sync emit fails, so happy-path emits
// don't pay a Postgres write tax.
//
// Design (sim-vetted, slice 3 round 1 review):
//   1. Try sync emit via aegis (2s budget). On success, return.
//   2. On budget exhaustion or network/server error: persist to manifest
//      via recordOperation(idempotent_retry). Reconciler drains.
//   3. On client error (4xx — bad event shape): rethrow. This is a
//      programmer error; manifest doesn't help.
//
// schema_version live in the BatonEvent. The registered execute() at
// reconcile-time validates the version BEFORE attempting to re-emit; if
// the version is unknown, the recovery strategy quarantines (sim's
// "old reconciler, new schema_version" scenario).

import { validate } from '../../covenant/index.js';
import { BudgetExceededError } from '../aegis/errors.js';
import { withResourceBudget } from '../aegis/index.js';
import { logger } from '../logger.js';
import { parkForReconcile, registerOperation } from '../operations/index.js';
import { recordComponentHealth } from '../stack-health/index.js';
import { BATON_EVENT_CONTRACT_ID, registerBatonEventContract } from './contract.js';
import {
  type BatonClient,
  BatonClientError,
  type BatonEvent,
  BatonNetworkError,
  BatonServerError,
  CURRENT_BATON_SCHEMA_VERSION,
} from './types.js';

export type EmitOptions = {
  readonly tenantId?: string;
  readonly correlationId?: string;
  // Override for tests; production passes a singleton.
  readonly client: BatonClient;
  readonly timeoutMs?: number;
};

export const BATON_EMIT_OP_KIND = 'reeve.baton.event.emit';

let registered = false;

// Register the recovery strategy. Idempotent — multiple calls are
// no-ops; needed because the call site may register at module load
// AND production startup explicitly. Test setup calls this directly.
export function registerBatonEmitOpKind(client: BatonClient): void {
  if (registered) return;
  registerOperation({
    opKind: BATON_EMIT_OP_KIND,
    execute: async (payload) => {
      // Reconciler-side validation: read schema_version FIRST without
      // parsing the rest. Sim's correction — old reconciler running
      // against a newer event must NOT attempt to deserialize.
      const version = (payload as { schema_version?: unknown }).schema_version;
      if (version !== CURRENT_BATON_SCHEMA_VERSION) {
        // The check_then_retry strategy below will catch this BEFORE
        // execute() runs. If we land here it means somebody is calling
        // execute() directly (e.g., a test) with an unsupported
        // version — refuse loudly.
        throw new Error(
          `baton: unsupported schema_version=${String(version)} (current=${CURRENT_BATON_SCHEMA_VERSION})`,
        );
      }
      const event = payload as unknown as BatonEvent;
      // Reconciler retry — no aegis wrap here (cron job has its own
      // budgeting; per-call timeout is enforced by AbortController
      // passed below).
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5_000);
      try {
        await client.emit(event, ac.signal);
      } finally {
        clearTimeout(timer);
      }
    },
    recovery: {
      kind: 'check_then_retry',
      check: async (payload) => {
        const version = (payload as { schema_version?: unknown }).schema_version;
        if (version !== CURRENT_BATON_SCHEMA_VERSION) {
          // Unknown schema → quarantine, do NOT re-emit.
          return 'unknown';
        }
        // Known schema → safe to retry. (We don't query Baton here;
        // Baton's idempotency on event_id makes re-emit safe even if
        // the original emit succeeded — a duplicate is acked, not
        // re-stored.)
        return 'not_started';
      },
    },
  });
  registered = true;
}

// Test-only: clear the registration so each test can re-register with
// a fresh client.
export function __test_resetBatonEmitRegistration(): void {
  registered = false;
}

// Public API. Sync emit fast-path; falls back to manifest on transient
// failure. Throws on programmer errors (4xx) — caller must handle.
export async function emitToBaton(event: BatonEvent, opts: EmitOptions): Promise<void> {
  registerBatonEmitOpKind(opts.client);
  registerBatonEventContract();

  // Slice 4 covenant validation: the BatonEvent shape MUST match the
  // declared contract before anything hits the wire. Strict-reject in
  // every env (egress contract; we control both sides).
  const validation = await validate({
    contractId: BATON_EVENT_CONTRACT_ID,
    direction: 'in',
    value: event,
    ...(opts.tenantId !== undefined ? { context: { tenantId: opts.tenantId } } : {}),
  });
  if (!validation.ok) {
    // Logged + persisted by validate(); throw a clean error to the caller.
    throw new Error(
      `baton: BatonEvent fails contract ${BATON_EVENT_CONTRACT_ID}: ${validation.violation.reason}`,
    );
  }

  const timeoutMs = opts.timeoutMs ?? 2_000;

  try {
    await withResourceBudget(
      {
        budget: { timeoutMs, signalRespecting: true },
        tags: {
          component: 'reeve.observability.baton',
          op: 'emit',
          ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
          ...(opts.correlationId !== undefined ? { correlationId: opts.correlationId } : {}),
        },
        primaryResourceClass: 'io',
      },
      async (signal) => opts.client.emit(event, signal),
    );
    // Sync success — no manifest row written. This is the happy path
    // and the bulk of emits. Record passive observation: baton is
    // healthy from this instance's perspective. Awaited so a stuck
    // observation write surfaces (sim Q5 fix).
    await recordComponentHealth('baton', 'healthy');
    return;
  } catch (err) {
    if (err instanceof BatonClientError) {
      // Programmer error. Manifest doesn't help — bad event shape will
      // fail the same way at reconcile time. Rethrow.
      logger.error(
        {
          eventType: event.event_type,
          eventId: event.event_id,
          status: err.status,
          body: err.body.slice(0, 200),
        },
        'baton.emit.client_error',
      );
      throw err;
    }
    // Transient: budget exhaustion, network error, 5xx. Persist to
    // manifest for the reconciler to drain.
    if (
      err instanceof BudgetExceededError ||
      err instanceof BatonNetworkError ||
      err instanceof BatonServerError
    ) {
      // Passive observation: baton is unreachable (network err) or
      // backpressured (5xx) or slow past budget. The state machine
      // aggregator will pick this up on its next cycle.
      const observedState =
        err instanceof BatonNetworkError
          ? 'unreachable'
          : err instanceof BatonServerError
            ? 'backpressured'
            : 'lagging';
      await recordComponentHealth(
        'baton',
        observedState,
        err instanceof Error ? err.message : String(err),
      );
      logger.warn(
        {
          eventType: event.event_type,
          eventId: event.event_id,
          errorClass: err.constructor.name,
          message: err instanceof Error ? err.message : String(err),
        },
        'baton.emit.deferred_to_manifest',
      );
      // Use the event_id as the op_id — replays are idempotent and the
      // unique partial index on op_id prevents duplicate manifest rows.
      // parkForReconcile writes 'in_flight' WITHOUT executing fn; the
      // reconciler picks it up on the next pass via the registered
      // execute() under check_then_retry recovery.
      const parked = await parkForReconcile({
        opId: event.event_id,
        opKind: BATON_EMIT_OP_KIND,
        payload: event as unknown as Record<string, unknown>,
        ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId as never } : {}),
      });
      if (!parked) {
        // Another caller already parked the same event_id (e.g., a
        // racing emit). That's fine — the reconciler will drain it.
        logger.info(
          { eventId: event.event_id, eventType: event.event_type },
          'baton.emit.deferred_already_parked',
        );
      }
      return;
    }
    // Unknown error — surface.
    throw err;
  }
}
