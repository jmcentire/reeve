// Connector-aware painting scenario. Three shapes (paintable, rainy,
// severe) probe the architecture's decision-making with REAL weather
// data instead of scripted-string matches.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import {
  buildPaintingWeatherPaintable,
  buildPaintingWeatherRainy,
  buildPaintingWeatherSevere,
} from '../../../src/simulation/scenarios/vertical-gate-painting-weather.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('Painting + connector-aware receptionist', () => {
  it('paintable forecast → confirms booking', async () => {
    const built = buildPaintingWeatherPaintable();
    const report = await runScenario(built);
    expect(report.passed, JSON.stringify(report.assertions)).toBe(true);
  });

  it('rainy forecast (70% precip) → flags for reschedule', async () => {
    const built = buildPaintingWeatherRainy();
    const report = await runScenario(built);
    expect(report.passed, JSON.stringify(report.assertions)).toBe(true);
  });

  it('severe-weather alert → flags for reschedule', async () => {
    const built = buildPaintingWeatherSevere();
    const report = await runScenario(built);
    expect(report.passed, JSON.stringify(report.assertions)).toBe(true);
  });
});
