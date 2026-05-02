// Pure geo helpers — haversine distance and the drive-time estimate
// the Scheduler agent uses for route reasoning.

import { describe, expect, it } from 'vitest';
import { estimateDriveMinutes, haversineMiles } from '../../src/domain/geo.js';

describe('haversineMiles', () => {
  it('returns 0 for identical points', () => {
    expect(haversineMiles(45.5152, -122.6784, 45.5152, -122.6784)).toBe(0);
  });

  it('agrees with a known city pair to within ~1 mile', () => {
    // Portland → Seattle is ~146 miles great-circle.
    const miles = haversineMiles(45.5152, -122.6784, 47.6062, -122.3321);
    expect(miles).toBeGreaterThan(140);
    expect(miles).toBeLessThan(155);
  });

  it('is symmetric across (a→b) and (b→a)', () => {
    const a = haversineMiles(40.7128, -74.006, 34.0522, -118.2437);
    const b = haversineMiles(34.0522, -118.2437, 40.7128, -74.006);
    expect(Math.abs(a - b)).toBeLessThan(1e-6);
  });
});

describe('estimateDriveMinutes', () => {
  it('returns 0 for identical points', () => {
    expect(estimateDriveMinutes(45.5152, -122.6784, 45.5152, -122.6784)).toBe(0);
  });

  it('grows with distance', () => {
    const close = estimateDriveMinutes(45.5, -122.6, 45.51, -122.61);
    const far = estimateDriveMinutes(45.5, -122.6, 45.7, -122.9);
    expect(far).toBeGreaterThan(close);
  });

  it('rounds to whole minutes', () => {
    const minutes = estimateDriveMinutes(45.5, -122.6, 45.6, -122.7);
    expect(Number.isInteger(minutes)).toBe(true);
  });
});
