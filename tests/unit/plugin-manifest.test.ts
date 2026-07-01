// Manifest validator tests. Asserts every required field is checked
// and the error messages name the field that failed.

import { describe, expect, it } from 'vitest';
import { ManifestValidationError, validateManifest } from '../../src/plugins/manifest.js';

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
