// Pure skill-job routing kernel. Given a job's requirements and a set of
// operators (with their skill profiles), returns each operator's
// eligibility, a 0..1 fit score, and human-readable reasons. The
// Logistics agent (v0.5, task #60) wraps this with workload and
// scheduling context to propose an assignment.
//
// Shape note: this kernel works on loose `JobMatchInput` and
// `OperatorMatchInput` records rather than committing to a `Job` domain
// type. Jobs land with the Scheduler/Logistics roles; until then the
// kernel is intentionally promiscuous about its inputs.
//
// NULL skill_profile semantics (per the migration): an operator with no
// skill profile accepts any job, any time, any place — they pass every
// hard filter. This is the v0 single-operator default.
//
// Why not Gale-Shapley: stable matching pays off when both sides express
// rich preferences over a many-to-many graph. Reeve's v0.5 reality is
// 1-3 technicians per tenant — the marginal value of a stable matching
// algorithm over "score and rank" is zero, and the readability cost is
// real.

import type { OperatorId, OperatorSkillProfile } from './types.js';

export interface JobMatchInput {
  // Skills the job demands. Empty/undefined means "no skill constraints".
  readonly requiredCertifications?: readonly string[];
  readonly requiredCategories?: readonly string[];
  // Geo of the job site. When omitted, distance scoring is skipped.
  readonly locationLat?: number;
  readonly locationLng?: number;
  // When the job must happen. When omitted, time-window scoring is skipped.
  readonly timeWindowStart?: Date;
  readonly timeWindowEnd?: Date;
  readonly durationHours?: number;
}

export interface OperatorMatchInput {
  readonly operatorId: OperatorId;
  // Operator home base for distance-from-site. Tenant address or
  // operator-specific home, whichever the caller has.
  readonly homeLat?: number;
  readonly homeLng?: number;
  readonly skillProfile: OperatorSkillProfile | null;
}

export interface MatchResult {
  readonly operatorId: OperatorId;
  readonly eligible: boolean;
  readonly score: number;
  readonly reasons: readonly string[];
}

const EARTH_MILES = 3958.7613;

// Ranks a set of operators against a job. Eligible candidates come first,
// sorted by descending score. Ineligible candidates are included so the
// caller can explain "why not" — Logistics needs that to tell the
// operator "no one available; here's why."
export function rankCandidates(
  job: JobMatchInput,
  operators: readonly OperatorMatchInput[],
): readonly MatchResult[] {
  const results = operators.map((op) => evaluateOperator(job, op));
  return results.slice().sort(compareResults);
}

function evaluateOperator(job: JobMatchInput, op: OperatorMatchInput): MatchResult {
  const reasons: string[] = [];

  // NULL skill profile: operator accepts any job, any time, any place.
  // Eligible by default; score is mid-range (we have no signal to rank
  // them above or below profiled operators).
  if (op.skillProfile === null) {
    reasons.push('no skill profile — operator accepts all jobs');
    return { operatorId: op.operatorId, eligible: true, score: 0.5, reasons };
  }

  // Hard filter: every required certification must be held.
  const missingCerts = missingFromSet(job.requiredCertifications, op.skillProfile.certifications);
  if (missingCerts.length > 0) {
    reasons.push(`missing certifications: ${missingCerts.join(', ')}`);
    return { operatorId: op.operatorId, eligible: false, score: 0, reasons };
  }

  // Hard filter: at least one required category overlaps with declared
  // job_categories. If the operator declared no jobCategories, they take
  // any category (matches the NULL-profile semantics, narrower scope).
  const opCategories = op.skillProfile.jobCategories;
  const requiredCategories = job.requiredCategories ?? [];
  if (
    requiredCategories.length > 0 &&
    opCategories &&
    opCategories.length > 0 &&
    !hasOverlap(requiredCategories, opCategories)
  ) {
    reasons.push(
      `no overlap between required categories (${requiredCategories.join(', ')}) and operator categories (${opCategories.join(', ')})`,
    );
    return { operatorId: op.operatorId, eligible: false, score: 0, reasons };
  }

  // Hard filter: distance within service radius (if both sides supply geo).
  let distanceMiles: number | undefined;
  if (
    typeof job.locationLat === 'number' &&
    typeof job.locationLng === 'number' &&
    typeof op.homeLat === 'number' &&
    typeof op.homeLng === 'number'
  ) {
    distanceMiles = haversineMiles(op.homeLat, op.homeLng, job.locationLat, job.locationLng);
    const radius = op.skillProfile.serviceRadiusMiles;
    if (typeof radius === 'number' && distanceMiles > radius) {
      reasons.push(`distance ${distanceMiles.toFixed(1)}mi exceeds service radius ${radius}mi`);
      return { operatorId: op.operatorId, eligible: false, score: 0, reasons };
    }
  }

  // Soft scoring. Each component contributes 0..1; combined as average so
  // the score remains 0..1 and missing components don't penalize.
  const components: number[] = [];

  if (typeof distanceMiles === 'number' && op.skillProfile.serviceRadiusMiles) {
    // Closer is better. 0 miles → 1.0; at the radius edge → 0.0.
    const proximity = 1 - distanceMiles / op.skillProfile.serviceRadiusMiles;
    components.push(clamp01(proximity));
    reasons.push(`distance ${distanceMiles.toFixed(1)}mi`);
  }

  if (
    op.skillProfile.preferredWindows &&
    op.skillProfile.preferredWindows.length > 0 &&
    job.timeWindowStart &&
    job.timeWindowEnd
  ) {
    const overlap = bestPreferredWindowOverlap(
      job.timeWindowStart,
      job.timeWindowEnd,
      op.skillProfile.preferredWindows,
    );
    components.push(overlap);
    reasons.push(`preferred-window overlap ${(overlap * 100).toFixed(0)}%`);
  }

  if (job.durationHours && op.skillProfile.dailyCapacityHours) {
    // Capacity fit: 1.0 if the job fits comfortably in a day; degrades
    // toward 0 as the job approaches or exceeds daily capacity.
    const capacityFit = clamp01(1 - job.durationHours / op.skillProfile.dailyCapacityHours);
    components.push(capacityFit);
    reasons.push(
      `capacity fit ${(capacityFit * 100).toFixed(0)}% (${job.durationHours}h vs ${op.skillProfile.dailyCapacityHours}h/day)`,
    );
  }

  // Category-overlap richness as a tiebreaker: more matching categories
  // = stronger fit.
  if (requiredCategories.length > 0 && opCategories && opCategories.length > 0) {
    const overlap = countOverlap(requiredCategories, opCategories);
    const richness = overlap / requiredCategories.length;
    components.push(richness);
    reasons.push(`matched ${overlap} of ${requiredCategories.length} required categories`);
  }

  const score = components.length > 0 ? average(components) : 0.5;
  if (reasons.length === 0) {
    // Eligible by default — no required certifications, no required
    // categories, no geo or time constraints supplied to score against.
    reasons.push('all hard constraints satisfied; no soft signals to score');
  }
  return { operatorId: op.operatorId, eligible: true, score, reasons };
}

function missingFromSet(
  required: readonly string[] | undefined,
  held: readonly string[] | undefined,
): readonly string[] {
  if (!required || required.length === 0) return [];
  const heldSet = new Set(held ?? []);
  return required.filter((r) => !heldSet.has(r));
}

function hasOverlap(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  return b.some((x) => setA.has(x));
}

function countOverlap(a: readonly string[], b: readonly string[]): number {
  const setA = new Set(a);
  let n = 0;
  for (const x of b) if (setA.has(x)) n++;
  return n;
}

// Fraction of the job's time window that overlaps the operator's
// best-matching preferred daily window. Compares only HH:MM portions —
// preferred windows are recurring daily, the job window is concrete.
function bestPreferredWindowOverlap(
  jobStart: Date,
  jobEnd: Date,
  preferred: readonly { start: string; end: string }[],
): number {
  const jobStartMin = jobStart.getUTCHours() * 60 + jobStart.getUTCMinutes();
  const jobEndMin = jobEnd.getUTCHours() * 60 + jobEnd.getUTCMinutes();
  const jobDuration = Math.max(1, jobEndMin - jobStartMin);

  let best = 0;
  for (const window of preferred) {
    const winStart = parseHourMin(window.start);
    const winEnd = parseHourMin(window.end);
    if (winStart === null || winEnd === null) continue;
    const overlapStart = Math.max(jobStartMin, winStart);
    const overlapEnd = Math.min(jobEndMin, winEnd);
    const overlap = Math.max(0, overlapEnd - overlapStart) / jobDuration;
    if (overlap > best) best = overlap;
  }
  return best;
}

function parseHourMin(s: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null;
  return h * 60 + min;
}

function haversineMiles(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_MILES * Math.asin(Math.min(1, Math.sqrt(a)));
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

function average(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function compareResults(a: MatchResult, b: MatchResult): number {
  // Eligible candidates first, then by score descending.
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
  return b.score - a.score;
}
