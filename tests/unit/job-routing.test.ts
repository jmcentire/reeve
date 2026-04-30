// Unit tests for the skill-job routing kernel.

import { describe, expect, it } from 'vitest';
import {
  type JobMatchInput,
  type OperatorMatchInput,
  rankCandidates,
} from '../../src/domain/job-routing.js';
import { type OperatorId, operatorId } from '../../src/domain/types.js';

const OP_A = operatorId('00000000-0000-0000-0000-000000000a01');
const OP_B = operatorId('00000000-0000-0000-0000-000000000b02');
const OP_C = operatorId('00000000-0000-0000-0000-000000000c03');

function op(
  id: OperatorId,
  skillProfile: OperatorMatchInput['skillProfile'],
  geo?: { lat: number; lng: number },
): OperatorMatchInput {
  return geo
    ? { operatorId: id, skillProfile, homeLat: geo.lat, homeLng: geo.lng }
    : { operatorId: id, skillProfile };
}

describe('rankCandidates — eligibility', () => {
  it('treats null skill profile as universally eligible', () => {
    const job: JobMatchInput = { requiredCertifications: ['master_plumber_OR'] };
    const operators = [op(OP_A, null)];
    const [r] = rankCandidates(job, operators);
    expect(r?.eligible).toBe(true);
    expect(r?.reasons.join(' ')).toMatch(/no skill profile/);
  });

  it('rejects operators missing required certifications', () => {
    const job: JobMatchInput = { requiredCertifications: ['master_plumber_OR'] };
    const operators = [op(OP_A, { certifications: ['journeyman_plumber'] })];
    const [r] = rankCandidates(job, operators);
    expect(r?.eligible).toBe(false);
    expect(r?.reasons.join(' ')).toMatch(/missing certifications.*master_plumber_OR/);
  });

  it('passes when no certifications are required', () => {
    const job: JobMatchInput = {};
    const operators = [op(OP_A, { certifications: [] })];
    const [r] = rankCandidates(job, operators);
    expect(r?.eligible).toBe(true);
  });

  it('rejects when no required category overlaps the operator profile', () => {
    const job: JobMatchInput = { requiredCategories: ['hvac'] };
    const operators = [op(OP_A, { jobCategories: ['drain', 'water_heater'] })];
    const [r] = rankCandidates(job, operators);
    expect(r?.eligible).toBe(false);
  });

  it('treats empty operator categories as "any category"', () => {
    const job: JobMatchInput = { requiredCategories: ['hvac'] };
    const operators = [op(OP_A, { jobCategories: [] })];
    const [r] = rankCandidates(job, operators);
    expect(r?.eligible).toBe(true);
  });

  it('rejects operators outside service radius', () => {
    // Job in Portland, OR; operator home in NYC; 10mi radius.
    const job: JobMatchInput = { locationLat: 45.5152, locationLng: -122.6784 };
    const operators = [op(OP_A, { serviceRadiusMiles: 10 }, { lat: 40.7128, lng: -74.006 })];
    const [r] = rankCandidates(job, operators);
    expect(r?.eligible).toBe(false);
    expect(r?.reasons.join(' ')).toMatch(/exceeds service radius/);
  });

  it('does not enforce distance when geo is missing on either side', () => {
    const job: JobMatchInput = {};
    const operators = [op(OP_A, { serviceRadiusMiles: 10 })];
    const [r] = rankCandidates(job, operators);
    expect(r?.eligible).toBe(true);
  });
});

describe('rankCandidates — ranking and scoring', () => {
  it('sorts eligible operators ahead of ineligible', () => {
    const job: JobMatchInput = { requiredCertifications: ['master_plumber_OR'] };
    const operators = [
      op(OP_A, { certifications: ['journeyman_plumber'] }), // ineligible
      op(OP_B, { certifications: ['master_plumber_OR'] }), // eligible
    ];
    const result = rankCandidates(job, operators);
    expect(result.map((r) => r.operatorId)).toEqual([OP_B, OP_A]);
  });

  it('prefers nearer operators when both are eligible', () => {
    const job: JobMatchInput = { locationLat: 45.5152, locationLng: -122.6784 };
    const operators = [
      // 10 miles away
      op(OP_A, { serviceRadiusMiles: 50 }, { lat: 45.5152, lng: -122.86 }),
      // ~1 mile away (closer)
      op(OP_B, { serviceRadiusMiles: 50 }, { lat: 45.5152, lng: -122.7 }),
    ];
    const result = rankCandidates(job, operators);
    const eligibleIds = result.filter((r) => r.eligible).map((r) => r.operatorId);
    expect(eligibleIds[0]).toBe(OP_B);
  });

  it('prefers operators whose preferred window covers the job time', () => {
    const job: JobMatchInput = {
      timeWindowStart: new Date('2026-04-30T14:00:00Z'),
      timeWindowEnd: new Date('2026-04-30T16:00:00Z'),
    };
    const operators = [
      // Prefers evenings — no overlap with 14-16 UTC.
      op(OP_A, { preferredWindows: [{ start: '20:00', end: '23:00' }] }),
      // Prefers afternoons — full overlap.
      op(OP_B, { preferredWindows: [{ start: '12:00', end: '18:00' }] }),
    ];
    const result = rankCandidates(job, operators);
    expect(result[0]?.operatorId).toBe(OP_B);
    expect(result[0]?.score).toBeGreaterThan(result[1]?.score ?? 1);
  });

  it('scores capacity fit higher when the job is small relative to daily capacity', () => {
    const job: JobMatchInput = { durationHours: 2 };
    const operators = [
      // 2h job vs 8h day → comfortable.
      op(OP_A, { dailyCapacityHours: 8 }),
      // 2h job vs 3h day → tight.
      op(OP_B, { dailyCapacityHours: 3 }),
    ];
    const result = rankCandidates(job, operators);
    expect(result[0]?.operatorId).toBe(OP_A);
  });

  it('rewards richer category overlap', () => {
    const job: JobMatchInput = { requiredCategories: ['drain', 'water_heater'] };
    const operators = [
      op(OP_A, { jobCategories: ['drain'] }), // 1 of 2
      op(OP_B, { jobCategories: ['drain', 'water_heater', 'rough_in'] }), // 2 of 2
    ];
    const result = rankCandidates(job, operators);
    expect(result[0]?.operatorId).toBe(OP_B);
  });

  it('returns score in [0,1] regardless of inputs', () => {
    const job: JobMatchInput = {
      requiredCategories: ['drain'],
      locationLat: 45.5152,
      locationLng: -122.6784,
      durationHours: 4,
      timeWindowStart: new Date('2026-04-30T14:00:00Z'),
      timeWindowEnd: new Date('2026-04-30T18:00:00Z'),
    };
    const operators = [
      op(
        OP_A,
        {
          jobCategories: ['drain'],
          dailyCapacityHours: 8,
          serviceRadiusMiles: 25,
          preferredWindows: [{ start: '08:00', end: '17:00' }],
        },
        { lat: 45.5152, lng: -122.7 },
      ),
      op(OP_B, null),
      op(OP_C, { jobCategories: ['hvac'] }),
    ];
    const result = rankCandidates(job, operators);
    for (const r of result) {
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(1);
    }
  });
});

describe('rankCandidates — explanation', () => {
  it('always returns reasons, eligible or not', () => {
    const job: JobMatchInput = { requiredCertifications: ['master_plumber_OR'] };
    const operators = [
      op(OP_A, { certifications: ['master_plumber_OR'] }),
      op(OP_B, { certifications: [] }),
    ];
    const result = rankCandidates(job, operators);
    for (const r of result) {
      expect(r.reasons.length).toBeGreaterThan(0);
    }
  });
});
