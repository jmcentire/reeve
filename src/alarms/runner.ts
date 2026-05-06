// Runner. For each alarm: aegis-wrap the query, evaluate predicate,
// dispatch action if tripped (state-based: suppress while currently
// firing; re-fire only after clear + cooldown). Sim-vetted V1.

import { BudgetExceededError } from '../observability/aegis/errors.js';
import { withResourceBudget } from '../observability/aegis/index.js';
import { logger } from '../observability/logger.js';
import { isCurrentlyFiring, tryClaimFire, tryMarkCleared } from '../persistence/alarm-state.js';
import { dispatchAction } from './dispatch.js';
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
      outcome: 'query_timeout',
      elapsedMs,
      ...(err instanceof Error ? { error: err.message } : {}),
    };
  }

  const tripped = def.predicate(value);
  const elapsedMs = performance.now() - t0;

  if (tripped) {
    const won = await tryClaimFire({
      alarmId: def.id,
      cooldownMs: def.cooldownMs,
      observedValue: detail ? `${value} (${detail})` : String(value),
      firedBy: getRunnerId(),
    });
    if (won) {
      await dispatchAction(def, value, detail);
      return { alarmId: def.id, value, tripped, outcome: 'fired', elapsedMs };
    }
    // Couldn't claim — either currently firing or in cooldown.
    const stillFiring = await isCurrentlyFiring(def.id);
    return {
      alarmId: def.id,
      value,
      tripped,
      outcome: stillFiring ? 'suppressed' : 'cooldown',
      elapsedMs,
    };
  }

  // Predicate false — clear if previously firing.
  const cleared = await tryMarkCleared(def.id);
  return {
    alarmId: def.id,
    value,
    tripped,
    outcome: cleared ? 'cleared' : 'noop',
    elapsedMs,
  };
}

export async function runAllAlarmsOnce(): Promise<readonly AlarmRunReport[]> {
  const reports: AlarmRunReport[] = [];
  for (const def of listAlarms()) {
    const r = await runOne(def);
    reports.push(r);
    if (r.outcome === 'fired') {
      logger.warn({ alarmId: def.id, value: r.value, elapsedMs: r.elapsedMs }, 'alarms.fired');
    }
  }
  return reports;
}
