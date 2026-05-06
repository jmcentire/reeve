// Chronicler-emit cron. Reads recent un-shipped events from the
// events table, POSTs each to canonical Chronicler's webhook, marks
// shipped. Best-effort: a chronicler-side outage stops the cron
// from advancing the cursor, but Reeve keeps writing events
// uninterrupted.
//
// Runs every 60s in the poller process. When CHRONICLER_HTTP_URL is
// unset, the chronicler client returns 'unreachable' and we skip
// the run.

import { emitChroniclerEvent } from '../observability/chronicler/client.js';
import { logger } from '../observability/logger.js';
import { markEventShipped, readUnshippedEvents } from '../persistence/chronicler-shipper.js';

// Maximum events shipped per run. Bounds the latency hit on the
// chronicler endpoint and keeps the per-cron pg query bounded.
const BATCH_SIZE = 100;

export type ShipResult = {
  readonly attempted: number;
  readonly shipped: number;
  readonly skipped_unreachable: number;
};

export async function shipEventsToChronicler(): Promise<ShipResult> {
  const events = await readUnshippedEvents({ limit: BATCH_SIZE });
  if (events.length === 0) {
    return { attempted: 0, shipped: 0, skipped_unreachable: 0 };
  }

  let shipped = 0;
  let skipped_unreachable = 0;
  for (const event of events) {
    const result = await emitChroniclerEvent({
      source: 'reeve',
      kind: event.eventType.startsWith('reeve.') ? event.eventType : `reeve.${event.eventType}`,
      timestamp: event.occurredAt.toISOString(),
      ...(event.correlationId ? { trace_id: event.correlationId } : {}),
      tenant_id: event.tenantId,
      component_id: event.actor,
      payload: event.payload,
    });

    if (result.status === 'ok') {
      await markEventShipped(event.id);
      shipped += 1;
    } else {
      // Chronicler unreachable — stop advancing the cursor for this
      // run. The unshipped events stay unshipped and the next cron
      // will retry. Log once per run, not per event.
      skipped_unreachable = events.length - shipped;
      logger.debug(
        { reason: result.reason, batch_size: events.length, shipped },
        'chronicler-shipper.unreachable_pause',
      );
      break;
    }
  }

  if (shipped > 0) {
    logger.info({ shipped, batch_size: events.length }, 'chronicler-shipper.batch_complete');
  }

  return { attempted: events.length, shipped, skipped_unreachable };
}
