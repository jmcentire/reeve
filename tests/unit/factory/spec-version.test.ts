// Unit tests for the pure spec-version digest + lineage logic
// (src/factory/spec-version.ts). No I/O — this is the leaf the persistence
// layer and the orchestration build on.
//
// Proves the two properties the PRD-refinement + architecture-agreement loop
// depends on: (1) the digest is over PRD + AGREED ARCHITECTURE (changing the
// architecture changes the digest — the architecture is genuinely part of the
// signed spec, not the PRD alone); (2) version lineage — v1 has a null parent,
// each amendment mints the next version referencing its parent's digest.

import { describe, expect, it } from 'vitest';
import type {
  FactoryArchModuleSurface,
  FactoryArchitectureDoc,
  FactoryLockedSpec,
  FactoryPrdSummary,
} from '../../../src/domain/factory/types.js';
import {
  buildNextSpecVersion,
  canonicalizeSpec,
  computeSpecDigest,
} from '../../../src/factory/spec-version.js';

const PRD: FactoryPrdSummary = {
  title: 'SMS opt-out keyword handling',
  problemStatement: 'Customers who reply STOP still receive outbound messages today.',
  acceptanceCriteria: 'A customer who replies STOP is suppressed within one message cycle.',
  affectedSurface: 'the outbound SMS shipper',
  concreteExample: 'A customer texts STOP at nine and still receives a reminder at nine oh five.',
  additiveScope:
    'Add a suppression-list module and a shipper pre-send check; no core files change.',
  narrative: 'Suppress messaging to anyone who opts out.',
};

const SURFACE_LIST: FactoryArchModuleSurface = {
  name: 'suppression-list',
  disposition: 'new',
  description: 'Stores opted-out numbers.',
};
const SURFACE_SHIPPER: FactoryArchModuleSurface = {
  name: 'outbound SMS shipper',
  disposition: 'composed',
  description: 'Consults the list.',
};

const ARCHITECTURE: FactoryArchitectureDoc = {
  overview: 'A new suppression-list module consulted by the shipper before send.',
  moduleSurfaces: [SURFACE_LIST, SURFACE_SHIPPER],
  dataModelDeltas: [{ change: 'new table sms_suppressions', detail: 'tenant-scoped, RLS.' }],
  integrations: [],
  risks: [{ risk: 'race between opt-out and queued send', mitigation: 'check at send time' }],
};

const SPEC: FactoryLockedSpec = { prd: PRD, architecture: ARCHITECTURE };

describe('computeSpecDigest', () => {
  it('is deterministic and independent of object key order', () => {
    const reordered: FactoryLockedSpec = {
      architecture: {
        risks: ARCHITECTURE.risks,
        integrations: ARCHITECTURE.integrations,
        dataModelDeltas: ARCHITECTURE.dataModelDeltas,
        moduleSurfaces: ARCHITECTURE.moduleSurfaces,
        overview: ARCHITECTURE.overview,
      },
      prd: PRD,
    };
    expect(computeSpecDigest(SPEC)).toBe(computeSpecDigest(reordered));
    // sha256 hex.
    expect(computeSpecDigest(SPEC)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('CHANGES when the architecture changes — the architecture is part of the spec', () => {
    const base = computeSpecDigest(SPEC);
    const differentArch: FactoryLockedSpec = {
      prd: PRD,
      architecture: {
        ...ARCHITECTURE,
        overview: 'A DIFFERENT design: reuse the compliance gateway instead.',
      },
    };
    expect(computeSpecDigest(differentArch)).not.toBe(base);

    // Even flipping one surface's disposition (composed↔new) moves the digest.
    const flipped: FactoryLockedSpec = {
      prd: PRD,
      architecture: {
        ...ARCHITECTURE,
        moduleSurfaces: [{ ...SURFACE_LIST, disposition: 'composed' }, SURFACE_SHIPPER],
      },
    };
    expect(computeSpecDigest(flipped)).not.toBe(base);
  });

  it('CHANGES when the PRD changes', () => {
    const base = computeSpecDigest(SPEC);
    const differentPrd: FactoryLockedSpec = {
      prd: { ...PRD, acceptanceCriteria: 'A reworded, different acceptance criterion entirely.' },
      architecture: ARCHITECTURE,
    };
    expect(computeSpecDigest(differentPrd)).not.toBe(base);
  });

  it('preserves array ORDER (a reordered surface list is a different spec)', () => {
    const base = computeSpecDigest(SPEC);
    const swapped: FactoryLockedSpec = {
      prd: PRD,
      architecture: { ...ARCHITECTURE, moduleSurfaces: [SURFACE_SHIPPER, SURFACE_LIST] },
    };
    expect(computeSpecDigest(swapped)).not.toBe(base);
  });

  it('canonicalizeSpec is inspectable and matches the hashed bytes', () => {
    const canon = canonicalizeSpec(SPEC);
    expect(canon).toContain('"overview"');
    // Keys are sorted: architecture < prd at the top level.
    expect(canon.indexOf('"architecture"')).toBeLessThan(canon.indexOf('"prd"'));
  });
});

describe('buildNextSpecVersion — lineage', () => {
  it('mints version 1 with a null parent for the first lock', () => {
    const v1 = buildNextSpecVersion(null, SPEC);
    expect(v1.version).toBe(1);
    expect(v1.parentDigest).toBeNull();
    expect(v1.digest).toBe(computeSpecDigest(SPEC));
  });

  it('a post-lock amendment mints v2 referencing v1 as its parent', () => {
    const v1 = buildNextSpecVersion(null, SPEC);
    const amendedSpec: FactoryLockedSpec = {
      prd: PRD,
      architecture: { ...ARCHITECTURE, overview: 'Amended: also expose an operator toggle.' },
    };
    const v2 = buildNextSpecVersion({ version: v1.version, digest: v1.digest }, amendedSpec);
    expect(v2.version).toBe(2);
    expect(v2.parentDigest).toBe(v1.digest);
    expect(v2.digest).toBe(computeSpecDigest(amendedSpec));
    expect(v2.digest).not.toBe(v1.digest);
  });

  it('re-locking byte-identical content re-hashes to the parent digest (a no-op the caller rejects)', () => {
    const v1 = buildNextSpecVersion(null, SPEC);
    const v2 = buildNextSpecVersion({ version: v1.version, digest: v1.digest }, SPEC);
    // Same content → same digest as its parent; the orchestration treats this
    // equality as a no-op amendment and refuses to mint a hollow version.
    expect(v2.digest).toBe(v1.digest);
  });
});
