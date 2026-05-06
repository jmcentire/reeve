// Graceful-shutdown protocol — the ORIGINAL slice 2.5 caller, now built
// on top of the operation manifest. SIGTERM flips a draining flag,
// stops pg-boss, and waits up to a deadline for in-flight ops to drain.
// What's left in the manifest is the next instance's problem (it gets
// claimed by the reconciler).
//
// This module exposes start/stop hooks the entrypoint uses; it does NOT
// register signal handlers itself (signal handler registration is a
// caller concern — different runtimes wire them differently).

import { listInFlightForInstance } from '../../persistence/operation-manifest.js';
import { logger } from '../logger.js';

let drainingFlag = false;

export function isDraining(): boolean {
  return drainingFlag;
}

// HTTP middleware shape: returns 503 with Retry-After when draining.
// Mounted at the top of the request stack.
export function drainingMiddleware<TCtx>(c: TCtx, next: () => Promise<void>): Promise<void> {
  if (drainingFlag) {
    type ResponseLike = {
      status: (code: number) => void;
      header: (name: string, value: string) => void;
    };
    const ctx = c as unknown as ResponseLike;
    ctx.status?.(503);
    ctx.header?.('Retry-After', '5');
    return Promise.resolve();
  }
  return next();
}

let cachedInstanceId: string | undefined;
function instanceId(): string {
  if (cachedInstanceId) return cachedInstanceId;
  cachedInstanceId = process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? `local-${process.pid}`;
  return cachedInstanceId;
}

// Initiate the shutdown protocol. Returns when:
//   - all in-flight ops on this instance have drained, OR
//   - the deadline expires
//
// Caller exits the process AFTER this resolves. SIGKILL handling (process
// truly dies before the deadline) is the OS's job; the reconciler picks
// up any leftover rows.
export async function beginGracefulShutdown(args: {
  // Total drain budget. Must be smaller than the runtime's SIGKILL grace
  // (Fly: 30s default).
  deadlineMs: number;
  // pg-boss instance — we tell it to stop; it returns when active jobs
  // complete or when the boss's own timeout fires (whichever sooner).
  // Optional so tests can pass null; production calls pass the real boss.
  pgBoss?: { stop: () => Promise<void> } | null;
  // Sleep between in-flight checks. Tests override.
  pollMs?: number;
}): Promise<{
  drained: boolean;
  remainingInFlight: number;
  elapsedMs: number;
}> {
  if (drainingFlag) {
    // Already draining — return current state.
    const remaining = await listInFlightForInstance(instanceId());
    return { drained: remaining.length === 0, remainingInFlight: remaining.length, elapsedMs: 0 };
  }
  drainingFlag = true;
  logger.warn(
    { instanceId: instanceId(), deadlineMs: args.deadlineMs },
    'operations.shutdown.draining',
  );

  const t0 = performance.now();
  const pollMs = args.pollMs ?? 200;

  // Stop pg-boss — it stops accepting new jobs and waits for active
  // workers to finish. If it hangs past our deadline, we exit anyway;
  // pg-boss's lock will time out server-side.
  if (args.pgBoss) {
    try {
      await args.pgBoss.stop();
    } catch (err) {
      logger.error(
        { error: err instanceof Error ? err.message : String(err) },
        'operations.shutdown.pgboss_stop_error',
      );
    }
  }

  // Poll the manifest until in-flight is empty or deadline.
  while (performance.now() - t0 < args.deadlineMs) {
    const remaining = await listInFlightForInstance(instanceId());
    if (remaining.length === 0) {
      const elapsedMs = performance.now() - t0;
      logger.info(
        { instanceId: instanceId(), elapsedMs: Math.round(elapsedMs) },
        'operations.shutdown.drained',
      );
      return { drained: true, remainingInFlight: 0, elapsedMs };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }

  // Deadline expired with rows still in flight. Log and let the caller
  // exit. The reconciler will pick those rows up.
  const remaining = await listInFlightForInstance(instanceId());
  const elapsedMs = performance.now() - t0;
  logger.warn(
    {
      instanceId: instanceId(),
      remainingInFlight: remaining.length,
      remainingOpKinds: remaining.map((r) => r.opKind),
      elapsedMs: Math.round(elapsedMs),
    },
    'operations.shutdown.deadline_exceeded',
  );
  return { drained: false, remainingInFlight: remaining.length, elapsedMs };
}

// Test-only: reset the draining flag between tests.
export function __test_resetDraining(): void {
  drainingFlag = false;
}
