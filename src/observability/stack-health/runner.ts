// Aggregator runner. Reads latest observations, derives mode (with
// cooldown), writes singleton. One run per call; the cron schedules
// it.

import {
  readLatestObservations,
  readSystemMode,
  writeSystemMode,
} from '../../persistence/stack-health.js';
import { logger } from '../logger.js';
import { applyCooldown, deriveMode, foldObservations } from './aggregator.js';
import { __test_clearSystemModeCache } from './registry.js';
import { COOLDOWN_MS } from './types.js';

let cachedAggregatorId: string | undefined;
function getAggregatorId(): string {
  if (cachedAggregatorId) return cachedAggregatorId;
  const instance = process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? `local-${process.pid}`;
  cachedAggregatorId = `aggregator-${instance}`;
  return cachedAggregatorId;
}

export type AggregatorRunResult = {
  readonly priorMode: string | null;
  readonly newMode: string;
  readonly cooldownActive: boolean;
};

export async function runAggregatorOnce(opts?: {
  cooldownMs?: number;
  now?: Date;
}): Promise<AggregatorRunResult> {
  const cooldownMs = opts?.cooldownMs ?? COOLDOWN_MS;
  const now = opts?.now ?? new Date();

  const observations = await readLatestObservations();
  const stackState = foldObservations(observations);
  const derived = deriveMode(stackState);

  const previous = await readSystemMode();
  const { mode, cooldownActive } = previous
    ? applyCooldown({
        previousMode: previous.mode,
        previousChangedAt: previous.derivedAt,
        newDerivedMode: derived,
        cooldownMs,
        now,
      })
    : { mode: derived, cooldownActive: false };

  await writeSystemMode({
    mode,
    stackState,
    derivedBy: getAggregatorId(),
    ...(cooldownActive && previous ? { derivedAt: previous.derivedAt } : {}),
  });
  __test_clearSystemModeCache();

  if (!previous || previous.mode !== mode) {
    logger.warn(
      {
        priorMode: previous?.mode ?? null,
        newMode: mode,
        derivedMode: derived,
        cooldownActive,
        stackState,
      },
      'stack-health.mode_changed',
    );
  }

  return {
    priorMode: previous?.mode ?? null,
    newMode: mode,
    cooldownActive,
  };
}
