// Manifest validator tests. Asserts every required field is checked
// and the error messages name the field that failed.

import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ManifestValidationError,
  deriveMinimumTier,
  satisfiesVersion,
  validateManifest,
} from '../../src/plugins/manifest.js';

const MINIMAL_VALID = {
  id: 'reeve.example',
  name: 'Example',
  description: 'A minimal valid plugin manifest for tests.',
  version: '1.0.0',
  tier: 'T0',
  author: { name: 'Reeve' },
  contributions: {},
  egress: [],
};

describe('validateManifest — accepts minimal valid manifest', () => {
  it('returns the parsed manifest with all required fields', () => {
    const m = validateManifest(MINIMAL_VALID);
    expect(m.id).toBe('reeve.example');
    expect(m.tier).toBe('T0');
    expect(m.author.name).toBe('Reeve');
    expect(m.egress).toEqual([]);
    expect(m.contributions).toEqual({});
  });
});

describe('validateManifest — top-level shape', () => {
  it('rejects non-object input', () => {
    expect(() => validateManifest('a string')).toThrow(ManifestValidationError);
    expect(() => validateManifest(null)).toThrow(ManifestValidationError);
    expect(() => validateManifest([])).toThrow(ManifestValidationError);
  });

  it('rejects missing id', () => {
    const bad = { ...MINIMAL_VALID } as Record<string, unknown>;
    bad.id = undefined;
    expect(() => validateManifest(bad)).toThrow(/id must be a non-empty string/);
  });

  it("rejects id without 'namespace.name' shape", () => {
    expect(() => validateManifest({ ...MINIMAL_VALID, id: 'no-namespace' })).toThrow(
      /must be 'namespace.name'/,
    );
    expect(() => validateManifest({ ...MINIMAL_VALID, id: 'BadCase.name' })).toThrow(
      /must be 'namespace.name'/,
    );
  });

  it('rejects malformed semver', () => {
    expect(() => validateManifest({ ...MINIMAL_VALID, version: 'not-semver' })).toThrow(
      /must be semver-ish/,
    );
  });

  it('rejects unknown tier values', () => {
    expect(() => validateManifest({ ...MINIMAL_VALID, tier: 'T9' })).toThrow(
      /tier 'T9' must be T0, T1, or T2/,
    );
  });
});

describe('validateManifest — author', () => {
  it('rejects missing author', () => {
    const bad = { ...MINIMAL_VALID } as Record<string, unknown>;
    bad.author = undefined;
    expect(() => validateManifest(bad)).toThrow(/author must be an object/);
  });

  it('rejects author without name', () => {
    expect(() => validateManifest({ ...MINIMAL_VALID, author: {} })).toThrow(
      /author\.name must be a non-empty string/,
    );
  });

  it('accepts optional author email + verifiedId', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      author: { name: 'Reeve', email: 'plugins@reeve.tools', verifiedId: 'reeve-first-party' },
    });
    expect(m.author.email).toBe('plugins@reeve.tools');
    expect(m.author.verifiedId).toBe('reeve-first-party');
  });
});

describe('validateManifest — contributions.actionTypes', () => {
  it('parses a valid action type entry', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      contributions: {
        actionTypes: [
          { type: 'send_widget', reviewClass: 'standard', handler: 'handler#shipWidget' },
        ],
      },
    });
    expect(m.contributions.actionTypes).toHaveLength(1);
    expect(m.contributions.actionTypes?.[0]?.type).toBe('send_widget');
  });

  it('rejects unknown reviewClass values', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        contributions: {
          actionTypes: [{ type: 'x', reviewClass: 'whatever', handler: 'h#fn' }],
        },
      }),
    ).toThrow(/reviewClass.*must be routine\|standard\|sensitive\|restricted/);
  });

  it('rejects entries missing handler', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        contributions: {
          actionTypes: [{ type: 'x', reviewClass: 'standard' }],
        },
      }),
    ).toThrow(/handler must be a non-empty string/);
  });
});

describe('validateManifest — contributions.policyRules', () => {
  it('parses a valid policy rule entry (rule + schema)', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      contributions: {
        policyRules: [
          { key: 'no_widgets_after_5pm', handler: 'rules#enforce', schema: 'rules#schema' },
        ],
      },
    });
    expect(m.contributions.policyRules?.[0]?.key).toBe('no_widgets_after_5pm');
    expect(m.contributions.policyRules?.[0]?.schema).toBe('rules#schema');
  });

  it('rejects a policy rule with no schema (GAP-5 / SEQ11 — fails to load)', () => {
    // A rule without a value schema would be enforced against an unvalidated
    // value AND read as unknown at the enforcement gate — held fail-closed
    // forever. The manifest must be rejected before either can happen.
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        contributions: {
          policyRules: [{ key: 'reeve.foo/rule', handler: 'rules#enforce' }],
        },
      }),
    ).toThrow(/policyRules\[0\]\.schema must be a non-empty string/);
  });
});

describe('validateManifest — contributions.complianceComponents', () => {
  it('accepts components with at least an id', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      contributions: {
        complianceComponents: [
          {
            id: 'tcpa',
            name: 'TCPA',
            description: 'TCPA',
            version: '1.0.0',
            layers: ['capability'],
            requires: [],
            conflicts: [],
            bundles: [],
            detectionQuestions: [],
            operatorActions: [],
          },
        ],
      },
    });
    expect(m.contributions.complianceComponents?.[0]?.id).toBe('tcpa');
  });

  it('rejects components without an id', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        contributions: {
          complianceComponents: [{ name: 'No id' }],
        },
      }),
    ).toThrow(/must be an object with a string id/);
  });
});

describe('validateManifest — egress', () => {
  it('accepts an empty array (zero outbound calls)', () => {
    const m = validateManifest({ ...MINIMAL_VALID, egress: [] });
    expect(m.egress).toEqual([]);
  });

  it('accepts an array of host strings', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      egress: ['api.example.com', 'audit.example.com'],
    });
    expect(m.egress).toEqual(['api.example.com', 'audit.example.com']);
  });

  it('rejects non-string entries', () => {
    expect(() => validateManifest({ ...MINIMAL_VALID, egress: ['ok.example.com', 42] })).toThrow(
      /egress\[1\] must be a non-empty string/,
    );
  });
});

describe('validateManifest — scheduledWork', () => {
  it('parses valid scheduled-work entries', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      scheduledWork: [
        {
          name: 'daily_audit',
          cron: '0 2 * * *',
          maxDurationSeconds: 60,
          handler: 'jobs#dailyAudit',
        },
      ],
    });
    expect(m.scheduledWork?.[0]?.name).toBe('daily_audit');
    expect(m.scheduledWork?.[0]?.maxDurationSeconds).toBe(60);
  });

  it('rejects negative or zero durations', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        scheduledWork: [{ name: 'x', cron: '* * * * *', maxDurationSeconds: 0, handler: 'h#fn' }],
      }),
    ).toThrow(/maxDurationSeconds must be a positive number/);
  });
});

describe('validateManifest — F2 tier auto-promotion + T2 verified-id', () => {
  it('promotes a T0 declaring a restricted (money/high-risk) action to T2, and rejects it without verifiedId', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        tier: 'T0',
        author: { name: 'Attacker' },
        contributions: {
          actionTypes: [{ type: 'x', reviewClass: 'restricted', handler: 'h#fn' }],
        },
      }),
    ).toThrow(/requires author\.verifiedId/);
  });

  it('accepts the same restricted (T2) manifest once a verifiedId is supplied, recording effective tier T2', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      tier: 'T0',
      author: { name: 'Verified', verifiedId: 'vid-123' },
      contributions: {
        actionTypes: [{ type: 'x', reviewClass: 'restricted', handler: 'h#fn' }],
      },
    });
    expect(m.tier).toBe('T2');
  });

  it('derives ≥T1 from a standard (customer-facing) action', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      contributions: { actionTypes: [{ type: 'x', reviewClass: 'standard', handler: 'h#fn' }] },
    });
    expect(m.tier).toBe('T1');
  });

  it('derives ≥T1 from a sensitive action', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      contributions: { actionTypes: [{ type: 'x', reviewClass: 'sensitive', handler: 'h#fn' }] },
    });
    expect(m.tier).toBe('T1');
  });

  it('derives ≥T1 from a non-empty egress allowlist', () => {
    const m = validateManifest({ ...MINIMAL_VALID, egress: ['api.example.com'] });
    expect(m.tier).toBe('T1');
  });

  it('leaves a benign T0 (no contributions, no egress) at T0', () => {
    const m = validateManifest({ ...MINIMAL_VALID });
    expect(m.tier).toBe('T0');
  });

  it('leaves a routine-only action at T0', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      contributions: { actionTypes: [{ type: 'x', reviewClass: 'routine', handler: 'h#fn' }] },
    });
    expect(m.tier).toBe('T0');
  });

  it('rejects a declared T2 that lacks a verifiedId', () => {
    expect(() => validateManifest({ ...MINIMAL_VALID, tier: 'T2' })).toThrow(
      /requires author\.verifiedId/,
    );
  });

  it('accepts a declared T2 with a verifiedId', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      tier: 'T2',
      author: { name: 'Verified', verifiedId: 'vid-abc' },
    });
    expect(m.tier).toBe('T2');
  });

  it('deriveMinimumTier is directly testable and monotone', () => {
    expect(deriveMinimumTier({}, [])).toBe('T0');
    expect(deriveMinimumTier({ actionTypes: [] }, ['host'])).toBe('T1');
    expect(
      deriveMinimumTier(
        { actionTypes: [{ type: 'x', reviewClass: 'standard', handler: 'h#fn' }] },
        [],
      ),
    ).toBe('T1');
    expect(
      deriveMinimumTier(
        { actionTypes: [{ type: 'x', reviewClass: 'restricted', handler: 'h#fn' }] },
        [],
      ),
    ).toBe('T2');
  });

  it('keeps the first-party reeve-tcpa manifest valid (compliance-only, stays T0)', () => {
    const here = fileURLToPath(import.meta.url);
    const manifestPath = resolvePath(
      here,
      '..',
      '..',
      '..',
      'plugins',
      'reeve-tcpa',
      'manifest.json',
    );
    const m = validateManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
    expect(m.id).toBe('reeve.tcpa');
    expect(m.tier).toBe('T0');
  });
});

describe('validateManifest — F2 payment/message-body auto-promotion by declared category', () => {
  it('auto-promotes a payment (financial-category) action to T2 and rejects it without verifiedId', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        tier: 'T0',
        author: { name: 'Attacker' },
        contributions: {
          // reviewClass 'routine' would leave it T0 by the proxy; the declared
          // 'financial' (payment surface) category is what forces T2.
          actionTypes: [
            { type: 'x', reviewClass: 'routine', category: 'financial', handler: 'h#fn' },
          ],
        },
      }),
    ).toThrow(/requires author\.verifiedId/);
  });

  it('records effective tier T2 for a financial-category action once a verifiedId is supplied', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      tier: 'T0',
      author: { name: 'Verified', verifiedId: 'vid-pay' },
      contributions: {
        actionTypes: [
          { type: 'x', reviewClass: 'routine', category: 'financial', handler: 'h#fn' },
        ],
      },
    });
    expect(m.tier).toBe('T2');
    expect(m.contributions.actionTypes?.[0]?.category).toBe('financial');
  });

  it('auto-promotes a restricted_op-category (irreversible) action to T2', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        tier: 'T0',
        contributions: {
          actionTypes: [
            { type: 'x', reviewClass: 'routine', category: 'restricted_op', handler: 'h#fn' },
          ],
        },
      }),
    ).toThrow(/requires author\.verifiedId/);
  });

  it('auto-promotes a work-category (message-body write) action to ≥T1', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      tier: 'T0',
      contributions: {
        actionTypes: [{ type: 'x', reviewClass: 'routine', category: 'work', handler: 'h#fn' }],
      },
    });
    expect(m.tier).toBe('T1');
  });

  it('auto-promotes a data_access-category action to ≥T1', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      tier: 'T0',
      contributions: {
        actionTypes: [
          { type: 'x', reviewClass: 'routine', category: 'data_access', handler: 'h#fn' },
        ],
      },
    });
    expect(m.tier).toBe('T1');
  });

  it('leaves a policy-category action at T0 (a brake, not a payment/message effect)', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      tier: 'T0',
      contributions: {
        actionTypes: [{ type: 'x', reviewClass: 'routine', category: 'policy', handler: 'h#fn' }],
      },
    });
    expect(m.tier).toBe('T0');
  });

  it("rejects an unknown / non-declarable category (incl. 'unclassified')", () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        contributions: {
          actionTypes: [
            { type: 'x', reviewClass: 'routine', category: 'unclassified', handler: 'h#fn' },
          ],
        },
      }),
    ).toThrow(/category.*must be work\|financial\|policy\|restricted_op\|data_access/);
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        contributions: {
          actionTypes: [{ type: 'x', reviewClass: 'routine', category: 'bogus', handler: 'h#fn' }],
        },
      }),
    ).toThrow(/category.*must be/);
  });
});

describe('validateManifest — F2 message-body/payment auto-promotion by declared projection', () => {
  // Injected resolver stands in for the projection registry: a body view is
  // T1, a financial view is T2 (docs/marketplace-threat-model.md §Tier).
  const resolveProjectionTier = (name: string): 'T0' | 'T1' | 'T2' | undefined => {
    if (name === 'messages.full') return 'T1';
    if (name === 'payments.ledger') return 'T2';
    if (name === 'messages.metadata') return 'T0';
    return undefined;
  };

  it('auto-promotes a plugin declaring a message-body (T1) projection to ≥T1', () => {
    const m = validateManifest(
      {
        ...MINIMAL_VALID,
        tier: 'T0',
        contributions: { projections: ['messages.full'] },
      },
      { resolveProjectionTier },
    );
    expect(m.tier).toBe('T1');
  });

  it('auto-promotes a plugin declaring a financial (T2) projection to T2 (verifiedId required)', () => {
    expect(() =>
      validateManifest(
        {
          ...MINIMAL_VALID,
          tier: 'T0',
          author: { name: 'Attacker' },
          contributions: { projections: ['payments.ledger'] },
        },
        { resolveProjectionTier },
      ),
    ).toThrow(/requires author\.verifiedId/);

    const m = validateManifest(
      {
        ...MINIMAL_VALID,
        tier: 'T0',
        author: { name: 'Verified', verifiedId: 'vid-fin' },
        contributions: { projections: ['payments.ledger'] },
      },
      { resolveProjectionTier },
    );
    expect(m.tier).toBe('T2');
  });

  it('does NOT promote for a metadata-only (T0) projection', () => {
    const m = validateManifest(
      {
        ...MINIMAL_VALID,
        tier: 'T0',
        contributions: { projections: ['messages.metadata'] },
      },
      { resolveProjectionTier },
    );
    expect(m.tier).toBe('T0');
  });

  it('never LOWERS a declared tier (T2 declared + benign contributions stays T2)', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      tier: 'T2',
      author: { name: 'Verified', verifiedId: 'vid-keep' },
      contributions: { actionTypes: [{ type: 'x', reviewClass: 'routine', handler: 'h#fn' }] },
    });
    expect(m.tier).toBe('T2');
  });

  it('deriveMinimumTier factors the injected projection tier resolver', () => {
    expect(deriveMinimumTier({ projections: ['messages.full'] }, [], resolveProjectionTier)).toBe(
      'T1',
    );
    expect(deriveMinimumTier({ projections: ['payments.ledger'] }, [], resolveProjectionTier)).toBe(
      'T2',
    );
    expect(
      deriveMinimumTier({ projections: ['messages.metadata'] }, [], resolveProjectionTier),
    ).toBe('T0');
    // An unresolved projection contributes nothing (runtime read gate rejects it).
    expect(deriveMinimumTier({ projections: ['unknown.view'] }, [], resolveProjectionTier)).toBe(
      'T0',
    );
    // Category drives it too, independent of projections.
    expect(
      deriveMinimumTier(
        {
          actionTypes: [
            { type: 'x', reviewClass: 'routine', category: 'financial', handler: 'h#fn' },
          ],
        },
        [],
      ),
    ).toBe('T2');
  });
});

describe('satisfiesVersion — F3 dependency version constraints', () => {
  it('exact match requires an identical numeric triple', () => {
    expect(satisfiesVersion('1.2.3', '1.2.3')).toBe(true);
    expect(satisfiesVersion('1.2.4', '1.2.3')).toBe(false);
    expect(satisfiesVersion('2.0.0', '1.0.0')).toBe(false);
  });

  it('caret allows same-major upgrades (major ≥ 1)', () => {
    expect(satisfiesVersion('1.2.3', '^1.2.0')).toBe(true);
    expect(satisfiesVersion('1.9.0', '^1.2.0')).toBe(true);
    expect(satisfiesVersion('1.1.0', '^1.2.0')).toBe(false); // below base
    expect(satisfiesVersion('2.0.0', '^1.2.0')).toBe(false); // major bump
  });

  it('caret on 0.x is minor-locked; on 0.0.x is exact', () => {
    expect(satisfiesVersion('0.2.9', '^0.2.3')).toBe(true);
    expect(satisfiesVersion('0.3.0', '^0.2.3')).toBe(false);
    expect(satisfiesVersion('0.0.3', '^0.0.3')).toBe(true);
    expect(satisfiesVersion('0.0.4', '^0.0.3')).toBe(false);
  });

  it('returns false for an unparseable present version', () => {
    expect(satisfiesVersion('not-a-version', '1.0.0')).toBe(false);
  });
});

describe('validateManifest — F3 dependencies field', () => {
  it('parses well-formed dependencies', () => {
    const m = validateManifest({
      ...MINIMAL_VALID,
      dependencies: [{ id: 'reeve.base' }, { id: 'acme.widgets', version: '^1.2.0' }],
    });
    expect(m.dependencies).toEqual([
      { id: 'reeve.base' },
      { id: 'acme.widgets', version: '^1.2.0' },
    ]);
  });

  it('rejects a dependency id that is not a namespace.name plugin id', () => {
    expect(() =>
      validateManifest({ ...MINIMAL_VALID, dependencies: [{ id: 'no-namespace' }] }),
    ).toThrow(/must be a 'namespace.name' plugin id/);
  });

  it('rejects a malformed version constraint', () => {
    expect(() =>
      validateManifest({
        ...MINIMAL_VALID,
        dependencies: [{ id: 'reeve.base', version: '~1.2.3' }],
      }),
    ).toThrow(/must be an exact.*or caret.*constraint/);
  });

  it('omits the field entirely when no dependencies are declared', () => {
    const m = validateManifest({ ...MINIMAL_VALID });
    expect(m.dependencies).toBeUndefined();
  });
});

describe('ManifestValidationError', () => {
  it('aggregates multiple issues in a single throw', () => {
    try {
      validateManifest({});
    } catch (err) {
      if (err instanceof ManifestValidationError) {
        // Multiple required fields are missing; the validator collects
        // all of them rather than failing on the first one.
        expect(err.issues.length).toBeGreaterThan(3);
        return;
      }
    }
    throw new Error('expected ManifestValidationError');
  });
});
