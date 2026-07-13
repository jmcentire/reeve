// Runner. For each alarm: aegis-wrap the query, evaluate predicate, and
// dispatch an action. Page actions retain a durable id so a failed send can
// retry on the next scheduler cycle without duplicating the external page.

import { randomUUID } from 'node:crypto';
import { BudgetExceededError } from '@stack/aegis';
import { withResourceBudget } from '@stack/aegis';
import { logger } from '../observability/logger.js';
import {
  getActiveAlarm,
  isCurrentlyFiring,
  markAlarmPageDelivered,
  tryClaimFire,
  tryMarkCleared,
} from '../persistence/alarm-state.js';
import { dispatchAction } from './dispatch.js';
import { emitAlarmHeartbeat, heartbeatBlockers, isAlarmHeartbeatConfigured } from './heartbeat.js';
import { listAlarms } from './registry.js';
import type { AlarmDefinition, AlarmRunReport } from './types.js';

const QUERY_BUDGET_MS = 10_000;

let cachedRunnerId: string | undefined;
function getRunnerId(): string {
  if (cachedRunnerId) return cachedRunnerId;
  const instance = process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? `local-${process.pid}`;
  cachedRunnerId = `alarm-runner-${instance}`;
  return cachedRunnerId;
}

async function runOne(def: AlarmDefinition): Promise<AlarmRunReport> {
  const t0 = performance.now();
  let value: number;
  let detail: string | undefined;
  try {
    const result = await withResourceBudget(
      {
        budget: { timeoutMs: QUERY_BUDGET_MS, signalRespecting: true },
        tags: { component: 'reeve.alarms.runner', op: def.id },
        primaryResourceClass: 'pg',
      },
      async () => def.query(),
    );
    value = result.value;
    detail = result.detail;
  } catch (err) {
    const elapsedMs = performance.now() - t0;
    const isTimeout = err instanceof BudgetExceededError;
    logger.error(
      {
        alarmId: def.id,
        error: err instanceof Error ? err.message : String(err),
        elapsedMs,
      },
      isTimeout ? 'alarms.query_timeout' : 'alarms.query_error',
    );
    return {
      alarmId: def.id,
      value: Number.NaN,
      tripped: false,
      outcome: isTimeout ? 'query_timeout' : 'query_error',
      elapsedMs,
      ...(err instanceof Error ? { error: err.message } : {}),
    };
  }

  const tripped = def.predicate(value);
  const elapsedMs = performance.now() - t0;

  if (tripped) {
    const claim = await tryClaimFire({
      alarmId: def.id,
      cooldownMs: def.cooldownMs,
      observedValue: detail ? `${value} (${detail})` : String(value),
      firedBy: getRunnerId(),
      ...(def.action.kind === 'page-operator' ? { pageOperationId: randomUUID() } : {}),
    });
    if (claim) {
      return dispatchClaimedAlarm(def, value, detail, elapsedMs, claim.pageOperationId, 'fired');
    }

    const active = await getActiveAlarm(def.id);
    if (
      active &&
      def.action.kind === 'page-operator' &&
      active.pageOperationId &&
      !active.pageDeliveredAt
    ) {
      return dispatchClaimedAlarm(
        def,
        value,
        detail,
        elapsedMs,
        active.pageOperationId,
        'delivery_retried',
      );
    }

    // Couldn't claim - either currently firing or in cooldown.
    const stillFiring = await isCurrentlyFiring(def.id);
    return {
      alarmId: def.id,
      value,
      tripped,
      outcome: stillFiring ? 'suppressed' : 'cooldown',
      elapsedMs,
    };
  }

  // Predicate false - clear if previously firing.
  const cleared = await tryMarkCleared(def.id);
  return {
    alarmId: def.id,
    value,
    tripped,
    outcome: cleared ? 'cleared' : 'noop',
    elapsedMs,
  };
}

async function dispatchClaimedAlarm(
  def: AlarmDefinition,
  value: number,
  detail: string | undefined,
  elapsedMs: number,
  pageOperationId: string | null,
  successOutcome: 'fired' | 'delivery_retried',
): Promise<AlarmRunReport> {
  try {
    await dispatchAction(def, value, detail, pageOperationId ?? undefined);
    if (def.action.kind === 'page-operator') {
      if (!pageOperationId) {
        throw new Error(`alarms: missing page operation id for ${def.id}`);
      }
      const marked = await markAlarmPageDelivered({
        alarmId: def.id,
        pageOperationId,
      });
      if (!marked) {
        throw new Error(`alarms: page delivery state lost ownership for ${def.id}`);
      }
    }
    return { alarmId: def.id, value, tripped: true, outcome: successOutcome, elapsedMs };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error({ alarmId: def.id, error, pageOperationId }, 'alarms.dispatch_failed');
    return {
      alarmId: def.id,
      value,
      tripped: true,
      outcome: 'dispatch_failed',
      elapsedMs,
      error,
    };
  }
}

export async function runAllAlarmsOnce(): Promise<readonly AlarmRunReport[]> {
  const reports: AlarmRunReport[] = [];
  for (const def of listAlarms()) {
    const r = await runOne(def);
    reports.push(r);
    if (
      r.outcome === 'fired' ||
      r.outcome === 'delivery_retried' ||
      r.outcome === 'dispatch_failed'
    ) {
      logger.warn({ alarmId: def.id, value: r.value, elapsedMs: r.elapsedMs }, 'alarms.notable');
    }
  }

  // Dead-man's switch: the external monitor pages when this ping STOPS
  // arriving. Emit ONLY after a fully-healthy pass — every declaration
  // evaluated and every claimed dispatch delivered. A cycle that threw
  // never reaches this line, and a pass containing query_error /
  // query_timeout / dispatch_failed withholds the ping so a chronically
  // broken control plane surfaces at the monitor instead of staying
  // silent. Emission failure is the watcher's problem, never the cycle's:
  // emitAlarmHeartbeat logs + swallows, so the reports still return.
  const blockers = heartbeatBlockers(reports);
  if (blockers.length === 0) {
    await emitAlarmHeartbeat();
  } else if (isAlarmHeartbeatConfigured()) {
    logger.warn(
      { blockers: blockers.map((b) => ({ alarmId: b.alarmId, outcome: b.outcome })) },
      'alarms.heartbeat_withheld',
    );
  }
  return reports;
}
