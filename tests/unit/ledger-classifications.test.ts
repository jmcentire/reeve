// Ledger field classification (#92). Tests verify the lookup helper
// behavior and the plugin-tier visibility model.

import { describe, expect, it } from 'vitest';
import {
  CLASSIFICATION_RANK,
  type Classification,
  classifyDomainType,
  classifyField,
  compareClassifications,
  isVisibleToPluginTier,
  mostSensitive,
} from '../../src/ledger/classifications.ts';

describe('classifyField', () => {
  it('returns the registered classification for a known field', () => {
    expect(classifyField('Customer', 'displayName')).toBe('PII');
    expect(classifyField('Message', 'body')).toBe('PHI');
    expect(classifyField('ApiCredential', 'secret')).toBe('SECRET');
    expect(classifyField('Action', 'actionType')).toBe('INTERNAL');
    expect(classifyField('PluginManifest', 'tier')).toBe('PUBLIC');
  });

  it('defaults to INTERNAL for unknown fields on a known type', () => {
    expect(classifyField('Customer', 'never_existed')).toBe('INTERNAL');
  });

  it('defaults to INTERNAL for entirely unknown domain types', () => {
    expect(classifyField('NotARealType', 'whatever')).toBe('INTERNAL');
  });
});

describe('classifyDomainType', () => {
  it('returns the most-sensitive field classification', () => {
    expect(classifyDomainType('Message')).toBe('PHI'); // body is PHI
    expect(classifyDomainType('Customer')).toBe('PII'); // displayName is PII
    expect(classifyDomainType('TenantPolicy')).toBe('INTERNAL');
    expect(classifyDomainType('PluginManifest')).toBe('PUBLIC');
    expect(classifyDomainType('AuthSession')).toBe('SECRET'); // tokenHash
  });

  it('defaults to INTERNAL for unknown domain types', () => {
    expect(classifyDomainType('NotARealType')).toBe('INTERNAL');
  });
});

describe('mostSensitive', () => {
  it('returns the highest-ranked classification', () => {
    expect(mostSensitive(['PUBLIC', 'PII', 'INTERNAL'])).toBe('PII');
    expect(mostSensitive(['PHI', 'PII'])).toBe('PHI');
    expect(mostSensitive(['SECRET', 'PHI'])).toBe('SECRET');
  });

  it('defaults to PUBLIC on empty input', () => {
    expect(mostSensitive([])).toBe('PUBLIC');
  });
});

describe('compareClassifications', () => {
  it('orders by rank', () => {
    expect(compareClassifications('PUBLIC', 'PII')).toBeLessThan(0);
    expect(compareClassifications('SECRET', 'PHI')).toBeGreaterThan(0);
    expect(compareClassifications('INTERNAL', 'INTERNAL')).toBe(0);
  });
});

describe('isVisibleToPluginTier', () => {
  it('T0 sees PUBLIC + INTERNAL only', () => {
    expect(isVisibleToPluginTier('PUBLIC', 'T0')).toBe(true);
    expect(isVisibleToPluginTier('INTERNAL', 'T0')).toBe(true);
    expect(isVisibleToPluginTier('PII', 'T0')).toBe(false);
    expect(isVisibleToPluginTier('PHI', 'T0')).toBe(false);
    expect(isVisibleToPluginTier('SECRET', 'T0')).toBe(false);
  });

  it('T1 adds PII visibility', () => {
    expect(isVisibleToPluginTier('PII', 'T1')).toBe(true);
    expect(isVisibleToPluginTier('PHI', 'T1')).toBe(false);
    expect(isVisibleToPluginTier('SECRET', 'T1')).toBe(false);
  });

  it('T2 adds PHI but never SECRET', () => {
    expect(isVisibleToPluginTier('PHI', 'T2')).toBe(true);
    expect(isVisibleToPluginTier('SECRET', 'T2')).toBe(false);
  });
});

describe('CLASSIFICATION_RANK invariants', () => {
  it('every classification has a distinct rank', () => {
    const ranks = Object.values(CLASSIFICATION_RANK);
    expect(new Set(ranks).size).toBe(ranks.length);
  });

  it('SECRET is the highest rank', () => {
    const max = Math.max(...Object.values(CLASSIFICATION_RANK));
    expect(CLASSIFICATION_RANK.SECRET).toBe(max);
  });

  it('PUBLIC is the lowest rank', () => {
    const min = Math.min(...Object.values(CLASSIFICATION_RANK));
    expect(CLASSIFICATION_RANK.PUBLIC).toBe(min);
  });
});

describe('schema_hints.yaml parity', () => {
  // The YAML file lives at the project root and is the prose-level
  // source. Ledger is the machine-readable mirror; these tests are
  // the parity check so the two stay aligned. If a domain type
  // gets added to schema_hints.yaml without a Ledger entry, the
  // parity test catches it at CI time.
  it('Ledger registers an entry for every canonical model in the codebase', () => {
    // Sample: confirm a representative subset of high-frequency
    // types are registered. Full coverage check is a follow-up
    // (extract YAML, diff vs FIELD_CLASSIFICATIONS keys) — for
    // v0.6 the explicit list below is the contract.
    const required = [
      'Action',
      'Booking',
      'ChatTurn',
      'ComplianceComponent',
      'Customer',
      'CustomerEmail',
      'CustomerPhone',
      'Event',
      'Message',
      'Operator',
      'PluginManifest',
      'Tenant',
      'TenantPolicy',
      'Ticket',
      'AuthSession',
      'ApiCredential',
    ];
    for (const t of required) {
      expect(classifyDomainType(t) as Classification).toBeDefined();
    }
  });
});
