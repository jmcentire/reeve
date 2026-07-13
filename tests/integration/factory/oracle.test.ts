// Integration tests for the spec-frozen acceptance ORACLE against a real
// Postgres (plan 06 Phase 2). Proves the load-bearing persistence + freeze
// properties:
//   - freezeOracleForSubmission derives the oracle from the SIGNED (locked) spec
//     version, persists it, and re-derivation via loadOracleGateInput matches;
//   - the freeze is IDEMPOTENT per spec digest (re-freezing the same signed spec
//     returns the same row, one audit event, no duplicate);
//   - RLS isolates the oracle to the owner tenant (tenant B sees none of A's);
//   - freezing with no locked spec fails closed (OracleFreezeError);
//   - the frozen oracle + audit event commit atomically.

import { afterAll, describe, expect, it } from 'vitest';
import type { FactoryLockedSpec } from '../../../src/domain/factory/types.js';
import type { Tenant } from '../../../src/domain/types.js';
import {
  OracleFreezeError,
  freezeOracleForSubmission,
  loadOracleGateInput,
} from '../../../src/factory/oracle-freeze.js';
import { computeOracleDigest, generateOracle } from '../../../src/factory/oracle.js';
import { computeSpecDigest } from '../../../src/factory/spec-version.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import {
  getLatestOracle,
  getOracleBySpecDigest,
} from '../../../src/persistence/factory-oracles.js';
import { recordSpecVersion } from '../../../src/persistence/factory-spec-versions.js';
import {
  type FactorySubmissionId,
  createSubmission,
} from '../../../src/persistence/factory-submissions.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const rand = () => Math.random().toString(36).slice(2, 10);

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

// Create a submission with a locked (signed) spec version, ready to freeze.
async function seedLockedSpec(
  tenant: Tenant,
  spec: FactoryLockedSpec = ADEQUATE_SPEC,
): Promise<FactorySubmissionId> {
  const submission = await createSubmission(tenant.id, {
    kind: 'feature_request',
    title: spec.prd.title,
    submittedBy: 'system:test',
  });
  await recordSpecVersion(tenant.id, {
    submissionId: submission.id,
    version: 1,
    digest: computeSpecDigest(spec),
    parentDigest: null,
    prd: spec.prd,
    architecture: spec.architecture,
    lockedBy: 'system:test',
  });
  return submission.id;
}

describe('factory oracle: freeze from the signed spec + persist + retrieve', () => {
  it('freezes the oracle from the locked spec and re-derivation matches', async () => {
    const tenant = await createTestTenant(`orc-${rand()}`);
    const submissionId = await seedLockedSpec(tenant);

    const frozen = await freezeOracleForSubmission({
      tenantId: tenant.id,
      submissionId,
      actor: 'system:test',
    });

    // The oracle's spec digest equals the locked spec version's digest.
    expect(frozen.specDigest).toBe(computeSpecDigest(ADEQUATE_SPEC));
    expect(frozen.oracleDigest).toBe(computeOracleDigest(generateOracle(ADEQUATE_SPEC)));
    expect(frozen.adequacy.adequate).toBe(true);

    // Persisted + retrievable by spec digest.
    const stored = mustBeDefined(
      await getOracleBySpecDigest(tenant.id, submissionId, frozen.specDigest),
    );
    expect(stored.oracleDigest).toBe(frozen.oracleDigest);
    expect(stored.adequate).toBe(true);

    // The merge-gate input re-derived from the persisted oracle is adequate and
    // bound to the same digests.
    const gateInput = mustBeDefined(
      await loadOracleGateInput(tenant.id, submissionId, frozen.specDigest),
    );
    expect(gateInput.adequate).toBe(true);
    expect(gateInput.oracleDigest).toBe(frozen.oracleDigest);
    expect(gateInput.specDigest).toBe(frozen.specDigest);

    // The freeze emitted its audit event atomically.
    const events = await listEvents(tenant.id, { eventType: 'factory_oracle_frozen' });
    expect(events).toHaveLength(1);
    expect(mustBeDefined(events[0]).payload.oracleDigest).toBe(frozen.oracleDigest);
  });

  it('is IDEMPOTENT: re-freezing the same signed spec returns the same row + one event', async () => {
    const tenant = await createTestTenant(`orc-${rand()}`);
    const submissionId = await seedLockedSpec(tenant);

    const first = await freezeOracleForSubmission({
      tenantId: tenant.id,
      submissionId,
      actor: 'system:test',
    });
    const second = await freezeOracleForSubmission({
      tenantId: tenant.id,
      submissionId,
      actor: 'system:test',
    });

    expect(second.record.id).toBe(first.record.id);
    const events = await listEvents(tenant.id, { eventType: 'factory_oracle_frozen' });
    expect(events).toHaveLength(1); // no duplicate audit on the idempotent re-freeze
  });

  it('fails closed when there is no locked spec to freeze from', async () => {
    const tenant = await createTestTenant(`orc-${rand()}`);
    const submission = await createSubmission(tenant.id, {
      kind: 'feature_request',
      title: 'no spec yet',
      submittedBy: 'system:test',
    });
    await expect(
      freezeOracleForSubmission({
        tenantId: tenant.id,
        submissionId: submission.id,
        actor: 'system:test',
      }),
    ).rejects.toBeInstanceOf(OracleFreezeError);
  });

  it('persists an INADEQUATE oracle honestly (adequate=false, uncovered recorded)', async () => {
    const tenant = await createTestTenant(`orc-${rand()}`);
    const spec: FactoryLockedSpec = {
      ...ADEQUATE_SPEC,
      architecture: {
        ...ADEQUATE_SPEC.architecture,
        integrations: [
          {
            name: 'Stripe payment charge',
            detail: 'Charges a processing fee via Stripe.',
          },
        ],
      },
    };
    const submissionId = await seedLockedSpec(tenant, spec);
    const frozen = await freezeOracleForSubmission({
      tenantId: tenant.id,
      submissionId,
      actor: 'system:test',
    });
    expect(frozen.adequacy.adequate).toBe(false);
    const stored = mustBeDefined(await getLatestOracle(tenant.id, submissionId));
    expect(stored.adequate).toBe(false);
    expect(stored.uncoveredSurfaces).toContain('integration:stripe-payment-charge');
  });
});

describe('factory oracle: RLS tenant isolation', () => {
  it('a tenant sees NONE of another tenant’s frozen oracles', async () => {
    const tenantA = await createTestTenant(`orc-a-${rand()}`);
    const tenantB = await createTestTenant(`orc-b-${rand()}`);
    const submissionA = await seedLockedSpec(tenantA);
    await freezeOracleForSubmission({
      tenantId: tenantA.id,
      submissionId: submissionA,
      actor: 'system:test',
    });

    // Tenant B, querying under its OWN context, sees nothing for A's submission.
    expect(await getLatestOracle(tenantB.id, submissionA)).toBeNull();
    expect(
      await getOracleBySpecDigest(tenantB.id, submissionA, computeSpecDigest(ADEQUATE_SPEC)),
    ).toBeNull();
  });
});
