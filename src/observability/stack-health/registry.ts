// Public passive-observation API. Call sites that detect a component's
// state should call recordComponentHealth (best-effort; failures don't
// propagate to the caller — observability must not poison the request
// path).

import { readSystemMode, recordComponentHealthRow } from '../../persistence/stack-health.js';
import { logger } from '../logger.js';
import type { ComponentState, StackComponent, StackState, SystemModeRead } from './types.js';
import { STALENESS_THRESHOLD_MS } from './types.js';

let cachedInstanceId: string | undefined;
function getInstanceId(): string {
  if (cachedInstanceId) return cachedInstanceId;
  cachedInstanceId = process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? `local-${process.pid}`;
  return cachedInstanceId;
}

// Returns true on successful write, false on persistence failure. Sim-
// vetted: callers should AWAIT this and decide what to do on failure
// (typically log; degraded observability is a signal in itself). The
// safety mechanism cannot rely on fire-and-forget.
export async function recordComponentHealth(
  component: StackComponent,
  state: ComponentState,
  detail?: string,
): Promise<boolean> {
  try {
    await recordComponentHealthRow({
      instanceId: getInstanceId(),
      component,
      state,
      ...(detail !== undefined ? { detail } : {}),
    });
    return true;
  } catch (err) {
    logger.error(
      {
        component,
        state,
        error: err instanceof Error ? err.message : String(err),
      },
      'stack-health.record_failed',
    );
    return false;
  }
}

// Read the current system mode. Application code branches on .mode AND
// .stale. When .stale is true, callers should treat as 'manual-only'
// even if .mode reads 'safe'.
//
// Sim-vetted: NO in-process cache. The singleton is a single PK-indexed
// row; PG keeps it in shared buffers and a SELECT is ~0.1ms. A safety
// gate cannot tolerate stale reads — five seconds of staleness on a
// deploy gate breaks the safety guarantee.
export async function getSystemMode(): Promise<SystemModeRead> {
  const row = await readSystemMode();
  const now = Date.now();
  if (!row) {
    // Singleton missing entirely — fail-closed.
    return {
      mode: 'manual-only',
      stackState: {} as StackState,
      derivedAt: new Date(0),
      derivedBy: 'fallback-missing-singleton',
      stale: true,
    };
  }

  const ageMs = now - row.derivedAt.getTime();
  const stale = ageMs > STALENESS_THRESHOLD_MS;
  return {
    mode: row.mode,
    stackState: row.stackState,
    derivedAt: row.derivedAt,
    derivedBy: row.derivedBy,
    stale,
  };
}

// Retained for test compatibility (the runner calls this after each
// aggregator pass). Now a no-op since the cache was removed.
export function __test_clearSystemModeCache(): void {
  // intentional no-op; cache removed
}
