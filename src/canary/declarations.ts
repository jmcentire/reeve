// Initial canary threshold declarations — V1 starter set.
//
// Sim-vetted: thresholds are NORMATIVE (operator-declared SLAs), not
// observed baselines. Tune by hand per endpoint. The set here covers
// the highest-stakes endpoints (LLM-backed agent paths and money-touching
// flows). Add more declarations as endpoints stabilize.

import { registerCanaryThreshold } from './registry.js';

let registered = false;

export function registerDefaultCanaryThresholds(): void {
  if (registered) return;

  // LLM-backed receptionist reply: P99 ~8s under normal load is the
  // observed pattern; 12s is the rollback threshold. <2% error rate
  // (4xx counted as user errors and excluded — see exclude list).
  registerCanaryThreshold({
    endpointId: 'reeve.agents.receptionist.send_email_reply',
    errorRateMaxPct: 2.0,
    p99LatencyMaxMs: 12_000,
    sampleWindowMs: 5 * 60_000,
    minObservations: 30,
    excludeErrorClasses: ['client_4xx'],
  });

  // Booking creation: latency-sensitive (user is waiting). <1% error,
  // <2s P99.
  registerCanaryThreshold({
    endpointId: 'reeve.web.bookings.create',
    errorRateMaxPct: 1.0,
    p99LatencyMaxMs: 2_000,
    sampleWindowMs: 5 * 60_000,
    minObservations: 50,
    excludeErrorClasses: ['client_4xx'],
  });

  // Inbound email orchestrator: the receptionist dispatch path. Lower
  // traffic than booking; widen the dwell to accumulate observations.
  registerCanaryThreshold({
    endpointId: 'reeve.agents.orchestrator.inbound_email',
    errorRateMaxPct: 2.0,
    p99LatencyMaxMs: 15_000,
    sampleWindowMs: 10 * 60_000,
    minObservations: 20,
    excludeErrorClasses: ['client_4xx'],
  });

  // Inbound SMS orchestrator: shorter messages, faster turnaround.
  registerCanaryThreshold({
    endpointId: 'reeve.agents.orchestrator.inbound_sms',
    errorRateMaxPct: 2.0,
    p99LatencyMaxMs: 10_000,
    sampleWindowMs: 10 * 60_000,
    minObservations: 20,
    excludeErrorClasses: ['client_4xx'],
  });

  // Inbound voice (voicemail/call): slower path due to transcription.
  // Higher latency budget; lower volume.
  registerCanaryThreshold({
    endpointId: 'reeve.agents.orchestrator.inbound_voice',
    errorRateMaxPct: 3.0,
    p99LatencyMaxMs: 30_000,
    sampleWindowMs: 15 * 60_000,
    minObservations: 10,
    excludeErrorClasses: ['client_4xx'],
  });

  // Public profile page: simple read endpoint; tight latency budget.
  registerCanaryThreshold({
    endpointId: 'reeve.web.public_profile.get',
    errorRateMaxPct: 0.5,
    p99LatencyMaxMs: 1_000,
    sampleWindowMs: 5 * 60_000,
    minObservations: 50,
    excludeErrorClasses: ['client_4xx'],
  });

  // Operator dashboard: authenticated; some DB queries; moderate budget.
  registerCanaryThreshold({
    endpointId: 'reeve.web.operator.dashboard',
    errorRateMaxPct: 1.0,
    p99LatencyMaxMs: 2_500,
    sampleWindowMs: 5 * 60_000,
    minObservations: 30,
    excludeErrorClasses: ['client_4xx'],
  });

  // Operator analyst: LLM-backed analytical queries. Wide budget.
  registerCanaryThreshold({
    endpointId: 'reeve.agents.business_analyst.run',
    errorRateMaxPct: 3.0,
    p99LatencyMaxMs: 20_000,
    sampleWindowMs: 10 * 60_000,
    minObservations: 10,
    excludeErrorClasses: ['client_4xx'],
  });

  // Onboarding flow: authenticated, multi-step; moderate budget.
  registerCanaryThreshold({
    endpointId: 'reeve.web.onboarding.submit',
    errorRateMaxPct: 1.0,
    p99LatencyMaxMs: 3_000,
    sampleWindowMs: 10 * 60_000,
    minObservations: 20,
    excludeErrorClasses: ['client_4xx'],
  });

  // Stripe webhook ingest: money-touching, must be reliable.
  registerCanaryThreshold({
    endpointId: 'reeve.web.webhooks.stripe',
    errorRateMaxPct: 0.5,
    p99LatencyMaxMs: 2_000,
    sampleWindowMs: 5 * 60_000,
    minObservations: 20,
    excludeErrorClasses: ['client_4xx'],
  });

  registered = true;
}

export function __test_resetDefaultCanaryRegistration(): void {
  registered = false;
}
