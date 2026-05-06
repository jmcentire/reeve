// Process-local registry of canary thresholds. Sim-vetted V1: sanity
// validation at registration time (positive numbers, sensible ranges).
// Historical-baseline validation is deferred to a future slice that
// has real traffic data.

import type { CanaryThreshold } from './types.js';

const thresholdsByEndpoint = new Map<string, CanaryThreshold>();

export class CanaryThresholdValidationError extends Error {
  override readonly name = 'CanaryThresholdValidationError';
  constructor(
    readonly endpointId: string,
    readonly field: string,
    reason: string,
  ) {
    super(`canary: threshold for ${endpointId} invalid (${field}): ${reason}`);
  }
}

export function registerCanaryThreshold(threshold: CanaryThreshold): void {
  validateThreshold(threshold);
  if (thresholdsByEndpoint.has(threshold.endpointId)) {
    throw new Error(
      `canary: threshold for endpointId=${threshold.endpointId} already registered. Each endpoint registers exactly once.`,
    );
  }
  thresholdsByEndpoint.set(threshold.endpointId, threshold);
}

export function listCanaryThresholds(): readonly CanaryThreshold[] {
  return Array.from(thresholdsByEndpoint.values());
}

export function lookupCanaryThreshold(endpointId: string): CanaryThreshold | undefined {
  return thresholdsByEndpoint.get(endpointId);
}

export function __test_clearCanaryRegistry(): void {
  thresholdsByEndpoint.clear();
}

function validateThreshold(t: CanaryThreshold): void {
  if (t.endpointId.length === 0) {
    throw new CanaryThresholdValidationError(t.endpointId, 'endpointId', 'must be non-empty');
  }
  if (t.errorRateMaxPct < 0 || t.errorRateMaxPct > 100) {
    throw new CanaryThresholdValidationError(
      t.endpointId,
      'errorRateMaxPct',
      `must be between 0 and 100; got ${t.errorRateMaxPct}`,
    );
  }
  if (t.p99LatencyMaxMs <= 0) {
    throw new CanaryThresholdValidationError(
      t.endpointId,
      'p99LatencyMaxMs',
      `must be positive; got ${t.p99LatencyMaxMs}`,
    );
  }
  if (t.sampleWindowMs < 60_000) {
    // Less than 1 min is meaningless — too few observations to draw
    // any conclusion. If you need a faster signal, your problem isn't
    // canary thresholds.
    throw new CanaryThresholdValidationError(
      t.endpointId,
      'sampleWindowMs',
      `must be >= 60000 (1 minute); got ${t.sampleWindowMs}`,
    );
  }
  if (t.minObservations < 1) {
    throw new CanaryThresholdValidationError(
      t.endpointId,
      'minObservations',
      `must be >= 1; got ${t.minObservations}`,
    );
  }
}
