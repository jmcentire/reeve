// Emit the registered canary thresholds as a single Baton event at
// process startup. Baton stores the snapshot and references it during
// canary auto-promotion decisions. Re-emitted on each restart so a
// rolling deploy refreshes Baton's view.
//
// Event shape: schema_version 1; payload = { thresholds: [...] }.

import { randomUUID } from 'node:crypto';
import { emitToBaton } from '../observability/baton/emit.js';
import type { BatonClient } from '../observability/baton/types.js';
import { CURRENT_BATON_SCHEMA_VERSION } from '../observability/baton/types.js';
import { logger } from '../observability/logger.js';
import { listCanaryThresholds } from './registry.js';

export async function emitCanaryThresholdsAtStartup(args: {
  batonClient: BatonClient;
}): Promise<void> {
  const thresholds = listCanaryThresholds();
  if (thresholds.length === 0) {
    logger.warn('canary.startup_emit: no thresholds registered; nothing to emit');
    return;
  }

  await emitToBaton(
    {
      event_id: randomUUID(),
      schema_version: CURRENT_BATON_SCHEMA_VERSION,
      event_type: 'reeve.canary.thresholds.registered',
      occurred_at: new Date().toISOString(),
      payload: {
        thresholds: thresholds.map((t) => ({
          endpoint_id: t.endpointId,
          error_rate_max_pct: t.errorRateMaxPct,
          p99_latency_max_ms: t.p99LatencyMaxMs,
          sample_window_ms: t.sampleWindowMs,
          min_observations: t.minObservations,
          ...(t.excludeErrorClasses ? { exclude_error_classes: t.excludeErrorClasses } : {}),
        })),
      },
    },
    { client: args.batonClient },
  );

  logger.info(
    { count: thresholds.length, endpoints: thresholds.map((t) => t.endpointId) },
    'canary.startup_emit',
  );
}
