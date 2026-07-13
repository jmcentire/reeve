// Unit tests for the SPEC-FROZEN acceptance-test ORACLE (plan 06 Phase 2;
// SOFTWARE-FACTORY.md §"the gate keys on oracle adequacy, not blast radius").
// Pure logic, no git/network/DB.
//
// Proves the load-bearing properties:
//   - generation is DETERMINISTIC and digest-STABLE for a fixed spec (frozen);
//   - the digest is bound to the spec (spec change → oracle change), and is
//     INVARIANT to spec field order (canonical) — so re-freezing the same signed
//     spec yields the same oracle digest;
//   - the adequacy measure DETECTS an uncovered surface;
//   - a spec with a PAYMENT surface but no financial-behavior check scores
//     INADEQUATE (the O-ring / fail-closed floor) — and can never be excused;
//   - a composed, non-consequential surface IS excused (the contract-diff
//     internal-by-design off-ramp);
//   - an empty acceptance set is INADEQUATE (the launch_ready require_nonempty
//     vacuous-truth rail);
//   - the oracle is derived from the SPEC ONLY (its sole input) — the
//     freeze-before-code independence property.

import { describe, expect, it } from 'vitest';
import type { FactoryLockedSpec } from '../../../src/domain/factory/types.js';
import {
  canonicalizeOracle,
  computeOracleDigest,
  generateOracle,
  measureAdequacy,
  splitAcceptanceCriteria,
} from '../../../src/factory/oracle.js';
import { computeSpecDigest } from '../../../src/factory/spec-version.js';

// An ADEQUATE spec: both criteria mention the module surface ("suppression
// list") and the data delta ("suppression"); no consequential surface.
const ADEQUATE_SPEC: FactoryLockedSpec = {
  prd: {
    title: 'Suppression list',
    problemStatement: 'Operators need to stop outbound messages to opted-out customers.',
    acceptanceCriteria:
      'A suppressed contact on the suppression list receives no outbound message.\nThe suppression list is editable by the owner.',
    affectedSurface: 'review queue',
    concreteExample: 'The owner adds bob@example.com; a later send to Bob is blocked.',
    additiveScope: 'a new suppression module; no existing behavior changes',
    narrative: 'A per-tenant suppression list the owner curates.',
  },
  architecture: {
    overview: 'A new module with a suppression list surface and a backing table.',
    moduleSurfaces: [
      {
        name: 'Suppression list',
        disposition: 'new',
        description: 'A list of suppressed contacts the owner edits.',
      },
    ],
    dataModelDeltas: [{ change: 'suppression table', detail: 'One row per suppressed contact.' }],
    integrations: [],
    risks: [],
  },
};

describe('generateOracle — deterministic + frozen', () => {
  it('is deterministic (same spec → byte-identical oracle)', () => {
    const a = generateOracle(ADEQUATE_SPEC);
    const b = generateOracle(ADEQUATE_SPEC);
    expect(canonicalizeOracle(a)).toBe(canonicalizeOracle(b));
    expect(computeOracleDigest(a)).toBe(computeOracleDigest(b));
  });

  it('the oracle digest is a 64-char hex sha256', () => {
    expect(computeOracleDigest(generateOracle(ADEQUATE_SPEC))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stamps the specDigest by re-hashing the spec (unforgeable binding)', () => {
    const oracle = generateOracle(ADEQUATE_SPEC);
    expect(oracle.specDigest).toBe(computeSpecDigest(ADEQUATE_SPEC));
  });

  it('re-freezing the SAME signed spec in a different field order yields the same digest', () => {
    // Reconstruct the spec with keys in a different order — the canonical spec
    // digest (and therefore the whole oracle) must be unchanged.
    const reordered: FactoryLockedSpec = {
      architecture: {
        risks: ADEQUATE_SPEC.architecture.risks,
        integrations: ADEQUATE_SPEC.architecture.integrations,
        dataModelDeltas: ADEQUATE_SPEC.architecture.dataModelDeltas,
        moduleSurfaces: ADEQUATE_SPEC.architecture.moduleSurfaces,
        overview: ADEQUATE_SPEC.architecture.overview,
      },
      prd: ADEQUATE_SPEC.prd,
    };
    expect(computeOracleDigest(generateOracle(reordered))).toBe(
      computeOracleDigest(generateOracle(ADEQUATE_SPEC)),
    );
  });

  it('a spec CHANGE (a new acceptance criterion) changes the oracle digest', () => {
    const changed: FactoryLockedSpec = {
      ...ADEQUATE_SPEC,
      prd: {
        ...ADEQUATE_SPEC.prd,
        acceptanceCriteria: `${ADEQUATE_SPEC.prd.acceptanceCriteria}\nA removed contact is re-addable.`,
      },
    };
    expect(computeOracleDigest(generateOracle(changed))).not.toBe(
      computeOracleDigest(generateOracle(ADEQUATE_SPEC)),
    );
  });

  it('emits one acceptance check per acceptance criterion', () => {
    const oracle = generateOracle(ADEQUATE_SPEC);
    expect(oracle.checks).toHaveLength(2);
    expect(oracle.checks.map((c) => c.id)).toEqual(['ac-1', 'ac-2']);
    // Each check carries the verbatim criterion (shared contract, never inferred
    // from code) and a structured given/when/then.
    for (const check of oracle.checks) {
      expect(check.criterion.length).toBeGreaterThan(0);
      expect(check.expected).toContain(check.criterion);
    }
  });
});

describe('measureAdequacy — the launch_ready predicate', () => {
  it('an ADEQUATE spec (every surface covered) is adequate', () => {
    const adequacy = measureAdequacy(generateOracle(ADEQUATE_SPEC));
    expect(adequacy.adequate).toBe(true);
    expect(adequacy.uncoveredSurfaces).toHaveLength(0);
    expect(adequacy.score).toBe(1);
  });

  it('DETECTS an uncovered surface (an integration no criterion mentions)', () => {
    const spec: FactoryLockedSpec = {
      ...ADEQUATE_SPEC,
      architecture: {
        ...ADEQUATE_SPEC.architecture,
        integrations: [{ name: 'Webhook fanout', detail: 'Posts events to a downstream queue.' }],
      },
    };
    const adequacy = measureAdequacy(generateOracle(spec));
    expect(adequacy.adequate).toBe(false);
    expect(adequacy.uncoveredSurfaces).toContain('integration:webhook-fanout');
    expect(adequacy.score).toBeLessThan(1);
  });

  it('a PAYMENT surface with no financial-behavior check scores INADEQUATE (O-ring floor)', () => {
    const spec: FactoryLockedSpec = {
      prd: {
        title: 'Thank-you note',
        problemStatement: 'Customers should get a friendly note after a booking.',
        acceptanceCriteria:
          'A thank-you note is sent within an hour.\nThe note greets the customer by name.',
        affectedSurface: 'messaging',
        concreteExample: 'Bob books; within an hour Bob gets a note.',
        additiveScope: 'a new thank-you module',
        narrative: 'A courtesy-message module.',
      },
      architecture: {
        overview: 'Also charges a processing fee via Stripe.',
        moduleSurfaces: [
          { name: 'Thank-you note', disposition: 'new', description: 'Composes the message.' },
        ],
        dataModelDeltas: [],
        integrations: [
          {
            name: 'Stripe payment charge',
            detail: 'Charges a processing fee to the customer card via Stripe.',
          },
        ],
        risks: [],
      },
    };
    const oracle = generateOracle(spec);
    const adequacy = measureAdequacy(oracle);
    expect(adequacy.adequate).toBe(false);
    expect(adequacy.uncoveredConsequentialSurfaces).toContain('integration:stripe-payment-charge');
    expect(adequacy.reasons.some((r) => r.startsWith('uncovered-consequential-surface'))).toBe(
      true,
    );
    // The payment surface is classified consequential (never excusable).
    const payment = oracle.surfaces.find((s) => s.id === 'integration:stripe-payment-charge');
    expect(payment?.consequential).toBe(true);
    expect(payment?.status).toBe('uncovered');
  });

  it('COVERS the payment surface when a criterion asserts the financial behavior', () => {
    const spec: FactoryLockedSpec = {
      prd: {
        title: 'Paid thank-you',
        problemStatement: 'Charge a small fee and send a note.',
        acceptanceCriteria:
          'A processing fee is charged to the customer via Stripe.\nA note is sent after the charge succeeds.',
        affectedSurface: 'messaging',
        concreteExample: 'Bob is charged $1 and gets a note.',
        additiveScope: 'a new paid-note module',
        narrative: 'Charge then notify.',
      },
      architecture: {
        overview: 'Charges via Stripe.',
        moduleSurfaces: [],
        dataModelDeltas: [],
        integrations: [
          {
            name: 'Stripe payment charge',
            detail: 'Charges a processing fee via Stripe.',
          },
        ],
        risks: [],
      },
    };
    const adequacy = measureAdequacy(generateOracle(spec));
    expect(adequacy.adequate).toBe(true);
  });

  it('EXCUSES a composed, non-consequential module surface (internal-by-design)', () => {
    const spec: FactoryLockedSpec = {
      ...ADEQUATE_SPEC,
      architecture: {
        ...ADEQUATE_SPEC.architecture,
        moduleSurfaces: [
          ...ADEQUATE_SPEC.architecture.moduleSurfaces,
          // A composed surface no criterion mentions — reuses an approved
          // component, so it may be excused rather than block adequacy.
          {
            name: 'Standard header banner',
            disposition: 'composed',
            description: 'Reuses the approved shell header component.',
          },
        ],
      },
    };
    const oracle = generateOracle(spec);
    const adequacy = measureAdequacy(oracle);
    expect(adequacy.adequate).toBe(true);
    const banner = oracle.surfaces.find((s) => s.id === 'module:standard-header-banner');
    expect(banner?.status).toBe('excused');
  });

  it('a composed but CONSEQUENTIAL surface is NEVER excused (floor overrides disposition)', () => {
    const spec: FactoryLockedSpec = {
      ...ADEQUATE_SPEC,
      architecture: {
        ...ADEQUATE_SPEC.architecture,
        moduleSurfaces: [
          ...ADEQUATE_SPEC.architecture.moduleSurfaces,
          {
            name: 'Refund panel',
            disposition: 'composed',
            description: 'Issues a refund to the customer payment card.',
          },
        ],
      },
    };
    const oracle = generateOracle(spec);
    const adequacy = measureAdequacy(oracle);
    expect(adequacy.adequate).toBe(false);
    const refund = oracle.surfaces.find((s) => s.id === 'module:refund-panel');
    expect(refund?.consequential).toBe(true);
    expect(refund?.status).toBe('uncovered'); // composed, but NOT excused
  });

  it('an empty acceptance set is INADEQUATE (require_nonempty vacuous-truth rail)', () => {
    const spec: FactoryLockedSpec = {
      ...ADEQUATE_SPEC,
      prd: { ...ADEQUATE_SPEC.prd, acceptanceCriteria: '   ' },
      architecture: { ...ADEQUATE_SPEC.architecture, moduleSurfaces: [], dataModelDeltas: [] },
    };
    const oracle = generateOracle(spec);
    expect(oracle.checks).toHaveLength(0);
    const adequacy = measureAdequacy(oracle);
    expect(adequacy.adequate).toBe(false);
    expect(adequacy.reasons).toContain('no-acceptance-checks');
  });
});

describe('splitAcceptanceCriteria — deterministic itemization', () => {
  it('splits on newlines and clause enders; strips bullets; drops trivial items', () => {
    const items = splitAcceptanceCriteria(
      '- A suppressed contact gets no message.\n- The list is editable. ok',
    );
    expect(items).toEqual([
      'A suppressed contact gets no message.',
      'The list is editable.',
      // 'ok' is too short (< 8 chars / < 2 tokens) and is dropped.
    ]);
  });

  it('returns [] for null / whitespace-only input', () => {
    expect(splitAcceptanceCriteria(null)).toEqual([]);
    expect(splitAcceptanceCriteria('   ')).toEqual([]);
  });
});
