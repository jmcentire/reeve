// Unit tests for slice 0.5's pure-function aggregator: foldObservations,
// deriveMode, applyCooldown. No I/O.

import { describe, expect, it } from 'vitest';
import {
  applyCooldown,
  deriveMode,
  foldObservations,
} from '../../src/observability/stack-health/index.js';
import type { ComponentHealthRow } from '../../src/persistence/stack-health.js';

function obs(
  instance: string,
  component: string,
  state: string,
  observedAt: Date = new Date(),
): ComponentHealthRow {
  return { instanceId: instance, component, state, detail: null, observedAt };
}

describe('foldObservations — worst-state-wins per component', () => {
  it('returns empty stack state when no observations', () => {
    expect(foldObservations([])).toEqual({});
  });

  it('takes the worst state across instances for the same component', () => {
    const result = foldObservations([
      obs('A', 'baton', 'healthy'),
      obs('B', 'baton', 'unreachable'),
      obs('C', 'baton', 'lagging'),
    ]);
    expect(result.baton).toBe('unreachable');
  });

  it('treats unknown component as advisory (no entry in StackState)', () => {
    const result = foldObservations([obs('A', 'unknown-component', 'healthy')]);
    expect(result).toEqual({});
  });

  it('treats unknown state as unreachable (fail-closed)', () => {
    const result = foldObservations([obs('A', 'baton', 'wat')]);
    expect(result.baton).toBe('unreachable');
  });

  it('handles multiple components independently', () => {
    const result = foldObservations([
      obs('A', 'baton', 'healthy'),
      obs('A', 'tessera', 'lagging'),
      obs('B', 'ledger', 'unreachable'),
    ]);
    expect(result.baton).toBe('healthy');
    expect(result.tessera).toBe('lagging');
    expect(result.ledger).toBe('unreachable');
  });
});

describe('deriveMode — DegradedMode derivation precedence', () => {
  it('returns safe when everything is healthy', () => {
    expect(deriveMode({ baton: 'healthy', tessera: 'healthy', ledger: 'healthy' })).toBe('safe');
  });

  it('returns safe with no observations (no components reported)', () => {
    expect(deriveMode({})).toBe('safe');
  });

  it('returns emergency-readonly when pg is unreachable (highest precedence)', () => {
    expect(
      deriveMode({
        pg: 'unreachable',
        ledger: 'unreachable',
        baton: 'unreachable',
      }),
    ).toBe('emergency-readonly');
  });

  it('returns manual-only when 2+ critical components are down', () => {
    expect(deriveMode({ baton: 'unreachable', tessera: 'unreachable' })).toBe('manual-only');
  });

  it('returns classification-fail-closed when only ledger is down', () => {
    expect(deriveMode({ ledger: 'unreachable' })).toBe('classification-fail-closed');
  });

  it('returns audit-degraded when only tessera is lagging', () => {
    expect(deriveMode({ tessera: 'lagging' })).toBe('audit-degraded');
  });

  it('returns baton-paused when only baton is unreachable', () => {
    expect(deriveMode({ baton: 'unreachable' })).toBe('baton-paused');
  });

  it('returns baton-paused when baton is backpressured', () => {
    expect(deriveMode({ baton: 'backpressured' })).toBe('baton-paused');
  });

  it('does not flip to manual-only when 2 components are degraded but not unreachable', () => {
    // Backpressure on baton + lagging tessera: mode is the more severe
    // single-component mode (audit-degraded or baton-paused). Per the
    // precedence list, audit-degraded ranks above baton-paused.
    expect(deriveMode({ baton: 'backpressured', tessera: 'lagging' })).toBe('audit-degraded');
  });
});

describe('applyCooldown — anti-flap on upgrade', () => {
  const now = new Date('2026-05-06T00:00:00Z');

  it('downgrade applies instantly (more severe wins)', () => {
    const r = applyCooldown({
      previousMode: 'safe',
      previousChangedAt: new Date(now.getTime() - 1000),
      newDerivedMode: 'manual-only',
      cooldownMs: 30_000,
      now,
    });
    expect(r.mode).toBe('manual-only');
    expect(r.cooldownActive).toBe(false);
  });

  it('upgrade within cooldown holds the worse mode', () => {
    const r = applyCooldown({
      previousMode: 'manual-only',
      previousChangedAt: new Date(now.getTime() - 5_000), // 5s ago
      newDerivedMode: 'safe',
      cooldownMs: 30_000,
      now,
    });
    expect(r.mode).toBe('manual-only');
    expect(r.cooldownActive).toBe(true);
  });

  it('upgrade after cooldown expires applies', () => {
    const r = applyCooldown({
      previousMode: 'manual-only',
      previousChangedAt: new Date(now.getTime() - 31_000), // 31s ago
      newDerivedMode: 'safe',
      cooldownMs: 30_000,
      now,
    });
    expect(r.mode).toBe('safe');
    expect(r.cooldownActive).toBe(false);
  });

  it('same mode is a no-op cooldown (treated as same severity)', () => {
    const r = applyCooldown({
      previousMode: 'baton-paused',
      previousChangedAt: new Date(now.getTime() - 1000),
      newDerivedMode: 'baton-paused',
      cooldownMs: 30_000,
      now,
    });
    expect(r.mode).toBe('baton-paused');
    expect(r.cooldownActive).toBe(false);
  });
});
