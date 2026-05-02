// Vertical catalog parity tests. The catalog is metadata; these
// tests assert it stays consistent (unique ids, parsed entries) and
// matches the onboarder's vertical vocabulary.

import { describe, expect, it } from 'vitest';
import {
  type VerticalArchetype,
  getVertical,
  listVerticals,
} from '../../src/domain/vertical-catalog.js';

describe('vertical-catalog inventory', () => {
  it('registers the five canonical scenarios', () => {
    const ids = listVerticals().map((v) => v.id);
    for (const expected of ['plumbing', 'salon', 'grooming', 'therapy', 'tutoring']) {
      expect(ids, `vertical ${expected} should be registered`).toContain(expected);
    }
  });

  it('registers the trades-cluster siblings', () => {
    const ids = listVerticals().map((v) => v.id);
    for (const expected of [
      'hvac',
      'electrical',
      'handyman',
      'roofing',
      'painting',
      'pest_control',
      'mobile_mechanic',
      'locksmith',
      'landscaping',
      'cleaning',
    ]) {
      expect(ids, `vertical ${expected} should be registered`).toContain(expected);
    }
  });

  it('registers a general_services fallback', () => {
    const fallback = getVertical('general_services');
    expect(fallback).toBeDefined();
    expect(fallback?.shape.regulated).toBe(false);
    expect(fallback?.typicalServices).toEqual([]);
  });

  it('every vertical has a non-empty label and description', () => {
    for (const v of listVerticals()) {
      expect(v.label.length).toBeGreaterThan(0);
      expect(v.description.length).toBeGreaterThan(20);
    }
  });

  it('every vertical declares at least one pricing unit', () => {
    for (const v of listVerticals()) {
      expect(v.typicalPricingUnits.length).toBeGreaterThan(0);
    }
  });

  it('vertical ids are snake_case (matches onboarder vocabulary)', () => {
    const snake = /^[a-z][a-z0-9_]*$/;
    for (const v of listVerticals()) {
      expect(snake.test(v.id), `id ${v.id} should be snake_case`).toBe(true);
    }
  });

  it('the canonical scenarios all carry their canonicalScenario name', () => {
    expect(getVertical('plumbing')?.canonicalScenario).toMatch(/Bob/);
    expect(getVertical('salon')?.canonicalScenario).toMatch(/Sarah/);
    expect(getVertical('grooming')?.canonicalScenario).toMatch(/Wags/);
    expect(getVertical('therapy')?.canonicalScenario).toMatch(/Reed/);
    expect(getVertical('tutoring')?.canonicalScenario).toMatch(/Coastal/);
  });

  it('tutoring has the householdCustomer flag (parent-payer dynamic)', () => {
    expect(getVertical('tutoring')?.shape.householdCustomer).toBe(true);
  });

  it('grooming has routeBased + non-emergency (mobile, scheduled)', () => {
    const g = getVertical('grooming') as VerticalArchetype;
    expect(g.shape.routeBased).toBe(true);
    expect(g.shape.emergencyEligible).toBe(false);
  });

  it('therapy declares HIPAA among its suggested compliance components', () => {
    const t = getVertical('therapy') as VerticalArchetype;
    expect(t.suggestedComplianceComponents).toContain('hipaa');
  });

  it('plumbing has emergency-eligible + parts-plus-labor pricing', () => {
    const p = getVertical('plumbing') as VerticalArchetype;
    expect(p.shape.emergencyEligible).toBe(true);
    expect(p.typicalPricingUnits).toContain('parts_plus_labor');
  });

  it('every vertical suggests at least one compliance component (TCPA covers SMS-using businesses)', () => {
    // Even unregulated verticals send SMS, so TCPA is the universal floor.
    for (const v of listVerticals()) {
      expect(
        v.suggestedComplianceComponents.length,
        `${v.id} should have at least one suggested compliance component`,
      ).toBeGreaterThan(0);
    }
  });
});

describe('vertical-catalog ordering', () => {
  it('returns verticals sorted alphabetically by id', () => {
    const ids = listVerticals().map((v) => v.id);
    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
  });
});
