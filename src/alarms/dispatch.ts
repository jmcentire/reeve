// Action dispatcher. Maps AlarmAction to concrete behavior.
// Sim-vetted: log-only is the default; emit-baton ties to slice 3;
// page-operator persists a Witness decision and delivers external mail.

import { randomUUID } from 'node:crypto';
import { emitToBaton } from '../observability/baton/emit.js';
import type { BatonClient } from '../observability/baton/types.js';
import { CURRENT_BATON_SCHEMA_VERSION } from '../observability/baton/types.js';
import { logger } from '../observability/logger.js';
import { pageOperator } from './page-operator.js';
import type { AlarmDefinition } from './types.js';

// Dispatch hook — production sets this to a real BatonClient. Tests
// can override. When unset, emit-baton actions log-only with a warning.
let configuredBatonClient: BatonClient | null = null;

export function setAlarmBatonClient(client: BatonClient | null): void {
  configuredBatonClient = client;
}

export function __test_resetAlarmBatonClient(): void {
  configuredBatonClient = null;
}

export async function dispatchAction(
  def: AlarmDefinition,
  value: number,
  detail: string | undefined,
  pageOperationId?: string,
): Promise<void> {
  switch (def.action.kind) {
    case 'log-only':
      logger.error(
        { alarmId: def.id, description: def.description, value, detail },
        'alarms.dispatch.log_only',
      );
      return;
    case 'emit-baton': {
      logger.error(
        { alarmId: def.id, eventType: def.action.eventType, value, detail },
        'alarms.dispatch.emit_baton',
      );
      if (!configuredBatonClient) {
        logger.warn({ alarmId: def.id }, 'alarms.dispatch.no_baton_client_configured');
        return;
      }
      try {
        await emitToBaton(
          {
            event_id: randomUUID(),
            schema_version: CURRENT_BATON_SCHEMA_VERSION,
            event_type: def.action.eventType,
            occurred_at: new Date().toISOString(),
            payload: {
              alarm_id: def.id,
              description: def.description,
              observed_value: value,
              ...(detail ? { detail } : {}),
            },
          },
          { client: configuredBatonClient },
        );
      } catch (err) {
        // Baton emit can fail (rejected by contract, network, etc.).
        // Don't throw out of the alarm dispatcher; the alarm itself
        // already fired (alarm_state row is set). Log and move on.
        logger.error(
          {
            alarmId: def.id,
            error: err instanceof Error ? err.message : String(err),
          },
          'alarms.dispatch.emit_baton_failed',
        );
      }
      return;
    }
    case 'page-operator': {
      if (!pageOperationId) {
        throw new Error(`alarms: page-operator requires a durable operation id for ${def.id}`);
      }
      await pageOperator({
        operationId: pageOperationId,
        alarmId: def.id,
        description: def.description,
        value,
        ...(detail ? { detail } : {}),
      });
      return;
    }
  }
}
