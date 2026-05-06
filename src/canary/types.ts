// Slice 5 of the production-stability roadmap. Canary thresholds Reeve
// declares for Baton's canary auto-promotion to consume.
//
// Threshold model: NORMATIVE (sim's distinction). Each threshold is the
// operator-declared SLA, NOT the observed historical baseline. A future
// slice may add a "tune from history" workflow that proposes updates;
// V1 is hand-tuned per route declaration.

export type CanaryThreshold = {
  // Stable endpoint identifier; matches the aegis tag op (e.g.,
  // 'reeve.web.bookings.create' or 'reeve.agents.receptionist.send_email_reply').
  readonly endpointId: string;

  // Maximum error rate (0..100) over the sample window for the canary
  // to be considered safe to promote. A canary observed above this
  // value at the end of the dwell window is rolled back.
  readonly errorRateMaxPct: number;

  // P99 latency budget in milliseconds. Same semantics as error rate.
  readonly p99LatencyMaxMs: number;

  // Dwell window for the canary observation. The canary must spend at
  // least this long under the thresholds before promotion.
  readonly sampleWindowMs: number;

  // Minimum observations for a meaningful sample. If the canary sees
  // fewer than this many requests in sampleWindowMs, the canary stays
  // pending (not promoted, not rolled back) — sample size is too small
  // to draw a conclusion.
  readonly minObservations: number;

  // Optional: classes of error to exclude from the rate computation
  // (e.g., 4xx errors that are user errors, not service errors). Free-
  // form; Baton interprets per its own taxonomy.
  readonly excludeErrorClasses?: readonly string[];
};
