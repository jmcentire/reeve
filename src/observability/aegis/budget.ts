// withResourceBudget: the slice-2 primitive. Wraps a blocking call with a
// declared budget, emits per-call timing and tags, and routes to a
// fallback (if declared) when the budget is exhausted.
//
// Contract (derived from docs/production-stability/containment-capability-matrix.md):
//   - Containable: cooperative async, fetch with AbortSignal, pg query
//     with statement_timeout. The primitive's timer fires, the wrapped
//     fn observes the signal, returns or rejects, the budget is honored.
//   - Uncontainable cooperatively: synchronous CPU burn. The primitive
//     sets the timer but the burn ignores it. Caller MUST set
//     `signalRespecting: false` when wrapping such code AND consider
//     worker_threads for actual containment.
//
// Multi-tenant addition (from slice 1.5's matrix): tags propagate via
// AsyncLocalStorage so nested calls inherit the tenant context. Per-call
// timing is emitted at the structured logger.

import { AsyncLocalStorage } from 'node:async_hooks';
import { recordTraceEntry } from '../../tracing/sampling.js';
import { logger } from '../logger.js';
import { AegisConfigError, BudgetExceededError, FallbackFailedError } from './errors.js';
import { type Tags, type WrapArgs, resourceClassRank } from './types.js';

const tagsContext = new AsyncLocalStorage<Tags>();

// Read the active aegis tags from the current async scope. Returns
// undefined if no aegis-wrapped fn is on the stack.
export function getAegisTags(): Tags | undefined {
  return tagsContext.getStore();
}

export async function withResourceBudget<T>(
  args: WrapArgs<T>,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // Wrap-time validation: fallback resourceClass must not outrank primary's.
  if (args.fallback) {
    const primaryRank = resourceClassRank(args.primaryResourceClass);
    const fallbackRank = resourceClassRank(args.fallback.resourceClass);
    if (fallbackRank > primaryRank) {
      throw new AegisConfigError(
        `fallback resourceClass=${args.fallback.resourceClass} (rank ${fallbackRank}) ` +
          `is more expensive than primary=${args.primaryResourceClass} (rank ${primaryRank}) ` +
          `for ${args.tags.component}.${args.tags.op}. Fallback paths cannot escalate resource use.`,
      );
    }
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), args.budget.timeoutMs);
  const t0 = performance.now();

  try {
    return await tagsContext.run(args.tags, async () => {
      try {
        const result = await fn(ac.signal);
        const elapsedOk = performance.now() - t0;
        logger.info(
          {
            component: args.tags.component,
            op: args.tags.op,
            tenantId: args.tags.tenantId,
            elapsedMs: Math.round(elapsedOk),
            primaryResourceClass: args.primaryResourceClass,
          },
          'aegis.ok',
        );
        recordTraceEntry({
          component: args.tags.component,
          op: args.tags.op,
          elapsedMs: elapsedOk,
          outcome: 'ok',
          ...(args.tags.tenantId !== undefined ? { tenantId: args.tags.tenantId } : {}),
        });
        return result;
      } catch (err) {
        const elapsed = performance.now() - t0;
        const isAbort =
          err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
        const exhausted = ac.signal.aborted || elapsed >= args.budget.timeoutMs;

        if (isAbort && exhausted) {
          // Budget exhausted. If fallback is registered, invoke it with a
          // FRESH signal (so it gets its own budget rather than inheriting
          // the exhausted one).
          if (args.fallback) {
            const fbAc = new AbortController();
            const fbTimer = setTimeout(() => fbAc.abort(), args.budget.timeoutMs);
            try {
              const fbResult = await args.fallback.fn(fbAc.signal);
              logger.warn(
                {
                  component: args.tags.component,
                  op: args.tags.op,
                  tenantId: args.tags.tenantId,
                  primaryElapsedMs: Math.round(elapsed),
                  fallbackResourceClass: args.fallback.resourceClass,
                  primaryResourceClass: args.primaryResourceClass,
                },
                'aegis.fallback_used',
              );
              recordTraceEntry({
                component: args.tags.component,
                op: args.tags.op,
                elapsedMs: elapsed,
                outcome: 'fallback',
                ...(args.tags.tenantId !== undefined ? { tenantId: args.tags.tenantId } : {}),
              });
              return fbResult;
            } catch (fbErr) {
              logger.error(
                {
                  component: args.tags.component,
                  op: args.tags.op,
                  tenantId: args.tags.tenantId,
                  originalError: (err as Error).message,
                  fallbackError: fbErr instanceof Error ? fbErr.message : String(fbErr),
                },
                'aegis.fallback_failed',
              );
              throw new FallbackFailedError(err as Error, fbErr as Error, args.tags);
            } finally {
              clearTimeout(fbTimer);
            }
          }
          // No fallback. Surface the budget-exceeded error.
          logger.warn(
            {
              component: args.tags.component,
              op: args.tags.op,
              tenantId: args.tags.tenantId,
              elapsedMs: Math.round(elapsed),
              timeoutMs: args.budget.timeoutMs,
            },
            'aegis.budget_exceeded',
          );
          recordTraceEntry({
            component: args.tags.component,
            op: args.tags.op,
            elapsedMs: elapsed,
            outcome: 'budget_exceeded',
            ...(args.tags.tenantId !== undefined ? { tenantId: args.tags.tenantId } : {}),
          });
          throw new BudgetExceededError(args.budget, elapsed, args.tags);
        }

        // The primary fn threw something OTHER than abort, OR aborted
        // before the budget was up (fn cancelled itself for its own
        // reasons). Don't swallow — it's the caller's error to handle.
        logger.info(
          {
            component: args.tags.component,
            op: args.tags.op,
            tenantId: args.tags.tenantId,
            elapsedMs: Math.round(elapsed),
            error: err instanceof Error ? err.message : String(err),
          },
          'aegis.primary_error',
        );
        throw err;
      }
    });
  } finally {
    clearTimeout(timer);
  }
}
