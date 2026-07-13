// Integration tests for the software-factory Phase-4 GATED MERGE against a real
// Postgres. Proves the load-bearing properties that close the #1 gap
// (decideMerge had zero callers):
//   - submitter approval → the manifest hash-chain grows, digest links intact;
//   - a T0 module with green gates + one enrolled-human approval → decideMerge
//     ALLOWS → promoted (status merged, promotion event carries the digest);
//   - an AGENT identity can never approve (identity.ts DENY-wins);
//   - DENY (missing gate / no approval) → refused, reasons recorded, NOT merged;
//   - changes_requested is a recorded state transition + feedback review;
//   - a consequential (T2) module needs TWO distinct human approvers;
//   - the auto-merge toggle both ways (the web route's decision, exercised at
//     the factory layer).

import { afterAll, describe, expect, it } from 'vitest';
import type { FactoryLockedSpec } from '../../../src/domain/factory/types.js';
import type { Tenant } from '../../../src/domain/types.js';
import {
  computeManifestDigest,
  verifyManifestDigest,
} from '../../../src/factory/evidence-manifest.js';
import type { FactorySodGate } from '../../../src/factory/evidence-manifest.js';
import {
  FactoryApprovalError,
  executePromotion,
  recordGeneratedModuleManifest,
  recordSubmitterApproval,
  requestChanges,
} from '../../../src/factory/merge-executor.js';
import {
  computeOracleDigest,
  generateOracle,
  measureAdequacy,
} from '../../../src/factory/oracle.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { listEvents } from '../../../src/persistence/events.js';
import {
  getLatestManifest,
  listManifestRevisions,
} from '../../../src/persistence/factory-module-manifests.js';
import { recordOracle } from '../../../src/persistence/factory-oracles.js';
import {
  type FactorySubmissionId,
  createSubmission,
  getSubmission,
  listReviews,
  setAutoMerge,
  transitionStatus,
} from '../../../src/persistence/factory-submissions.js';
import { createOperator } from '../../../src/persistence/operators.js';
import type { PluginTier } from '../../../src/plugins/manifest.js';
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

const GREEN_GATES: readonly FactorySodGate[] = [
  { id: 'check-additive-only', status: 'passed', detail: '0 violations' },
  { id: 'validate-manifest', status: 'passed', detail: 'valid' },
  { id: 'tests', status: 'passed', detail: 'green' },
  { id: 'build', status: 'passed', detail: 'clean' },
];

const rand = () => Math.random().toString(36).slice(2, 10);

// An ADEQUATE locked spec: the two acceptance criteria mention the module
// surface ("suppression list") and the data delta ("suppression"), so every
// enumerated surface is covered by a check. No consequential surface.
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

interface Fixture {
  readonly tenant: Tenant;
  readonly submitterEmail: string;
  readonly submitterId: string;
  readonly submissionId: FactorySubmissionId;
  readonly genesisDigest: string;
}

async function setup(
  opts: {
    readonly tier?: PluginTier;
    readonly gates?: readonly FactorySodGate[];
    readonly categories?: readonly string[];
    // Override the locked spec to exercise an inadequate oracle. Defaults to the
    // ADEQUATE spec so the ordinary ALLOW paths pass.
    readonly spec?: FactoryLockedSpec;
  } = {},
): Promise<Fixture> {
  const tenant = await createTestTenant('merge');
  const submitterEmail = `submitter-${rand()}@example.com`;
  const operator = await createOperator(tenant.id, {
    email: submitterEmail,
    displayName: 'Sam Submitter',
    role: 'owner',
    status: 'active',
  });
  const submission = await createSubmission(tenant.id, {
    kind: 'feature_request',
    title: 'Add a suppression list',
    submittedBy: operator.id,
  });
  await transitionStatus(tenant.id, submission.id, 'in_demo', 'system:test');

  // Freeze the acceptance oracle from the (signed) spec — before recording the
  // module manifest. The manifest binds the oracle digest; the gate re-derives
  // adequacy from THIS persisted oracle at merge time.
  const oracle = generateOracle(opts.spec ?? ADEQUATE_SPEC);
  const adequacy = measureAdequacy(oracle);
  const oracleDigest = computeOracleDigest(oracle);
  await recordOracle(tenant.id, {
    submissionId: submission.id,
    specDigest: oracle.specDigest,
    oracleDigest,
    adequate: adequacy.adequate,
    totalSurfaces: adequacy.totalSurfaces,
    coveredSurfaces: adequacy.coveredSurfaces,
    uncoveredSurfaces: adequacy.uncoveredSurfaces,
    oracle,
    actor: 'system:test',
  });

  const { digest } = await recordGeneratedModuleManifest({
    tenantId: tenant.id,
    submissionId: submission.id,
    moduleId: 'acme.suppression',
    specDigest: oracle.specDigest,
    oracleDigest,
    oracleAdequate: adequacy.adequate,
    oracleUncoveredSurfaces: adequacy.uncoveredSurfaces,
    moduleTier: opts.tier ?? 'T0',
    declaredActionCategories: opts.categories ?? [],
    gates: opts.gates ?? GREEN_GATES,
    actor: 'system:test',
  });
  return {
    tenant,
    submitterEmail,
    submitterId: operator.id,
    submissionId: submission.id,
    genesisDigest: digest,
  };
}

// Add another active operator (a non-owner — a tenant may have only one owner)
// to serve as a second enrolled-human approver for a consequential module. The
// enrolled-human check is role-independent: any active, non-agent operator
// qualifies.
async function addOperator(tenant: Tenant): Promise<string> {
  const email = `second-${rand()}@example.com`;
  await createOperator(tenant.id, {
    email,
    displayName: 'Dana Second',
    role: 'journeyman',
    status: 'active',
  });
  return email;
}

describe('factory merge gate: approve → ALLOW → promote', () => {
  it('records a hash-chained approval and promotes a T0 module with green gates', async () => {
    const f = await setup();

    await recordSubmitterApproval({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      approverIdentity: f.submitterEmail,
      actor: f.submitterId,
    });

    // The chain grew: genesis(rev0) → approval(rev1); links intact.
    const chain = await listManifestRevisions(f.tenant.id, f.submissionId);
    expect(chain.map((r) => r.revision)).toEqual([0, 1]);
    const [genesis, approval] = chain;
    expect(mustBeDefined(genesis).kind).toBe('genesis');
    expect(mustBeDefined(approval).kind).toBe('approval');
    expect(mustBeDefined(approval).previousDigest).toBe(mustBeDefined(genesis).digest);
    expect(mustBeDefined(approval).approverHumanId).toBe(f.submitterId);
    // Every revision's stored digest matches its stored content (tamper-evident).
    for (const rev of chain) {
      expect(verifyManifestDigest(rev.manifest, rev.digest)).toBe(true);
      expect(computeManifestDigest(rev.manifest)).toBe(rev.digest);
    }

    // Submission is now human-approved (not yet merged — the gate runs at promote).
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('approved');

    // Explicit promote (auto-merge OFF): the gate ALLOWS → merged.
    const result = await executePromotion({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      actor: f.submitterId,
    });
    expect(result.decision.allowed).toBe(true);
    expect(result.promoted).toBe(true);
    const head = mustBeDefined(await getLatestManifest(f.tenant.id, f.submissionId));
    expect(result.manifestDigest).toBe(head.digest);
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('merged');

    // The promotion event records the promoted manifest digest.
    const promoted = await listEvents(f.tenant.id, { eventType: 'factory_module_promoted' });
    expect(promoted).toHaveLength(1);
    expect(mustBeDefined(promoted[0]).payload.manifestDigest).toBe(head.digest);
  });
});

describe('factory merge gate: fail-closed DENY paths', () => {
  it('an AGENT identity can never approve (identity.ts DENY-wins)', async () => {
    const f = await setup();
    await expect(
      recordSubmitterApproval({
        tenantId: f.tenant.id,
        submissionId: f.submissionId,
        approverIdentity: 'claude-bot@anthropic.com',
        actor: f.submitterId,
      }),
    ).rejects.toMatchObject({ code: 'approver-rejected' });

    // No approval revision was recorded; the submission did not advance.
    const chain = await listManifestRevisions(f.tenant.id, f.submissionId);
    expect(chain).toHaveLength(1);
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('in_demo');
  });

  it('rejects with the approver-is-agent violation code', async () => {
    const f = await setup();
    try {
      await recordSubmitterApproval({
        tenantId: f.tenant.id,
        submissionId: f.submissionId,
        approverIdentity: 'gemini@google.com',
        actor: f.submitterId,
      });
      throw new Error('expected the agent approval to be rejected');
    } catch (err) {
      expect(err).toBeInstanceOf(FactoryApprovalError);
      const codes = (err as FactoryApprovalError).violations.map((v) => v.code);
      expect(codes).toContain('approver-is-agent');
    }
  });

  it('a missing hermetic gate → decideMerge DENIES → not promoted, reasons recorded', async () => {
    // Genesis with the build gate omitted.
    const f = await setup({
      gates: [
        { id: 'check-additive-only', status: 'passed', detail: 'ok' },
        { id: 'validate-manifest', status: 'passed', detail: 'ok' },
        { id: 'tests', status: 'passed', detail: 'ok' },
      ],
    });
    await recordSubmitterApproval({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      approverIdentity: f.submitterEmail,
      actor: f.submitterId,
    });

    const result = await executePromotion({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      actor: f.submitterId,
    });
    expect(result.promoted).toBe(false);
    expect(result.decision.allowed).toBe(false);
    expect(result.decision.reasons).toContain('hermetic-gate-missing:build');
    // NOT merged — stays approved.
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('approved');
    const denied = await listEvents(f.tenant.id, { eventType: 'factory_merge_denied' });
    expect(denied.length).toBeGreaterThanOrEqual(1);
    expect(mustBeDefined(denied[0]).payload.reasons).toContain('hermetic-gate-missing:build');
  });

  it('no approval yet → DENY (insufficient approvers), never promotes', async () => {
    const f = await setup();
    const result = await executePromotion({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      actor: f.submitterId,
    });
    expect(result.promoted).toBe(false);
    expect(result.decision.reasons.some((r) => r.startsWith('insufficient-approvers'))).toBe(true);
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('in_demo');
  });

  it('rejects an approval whose reviewed digest no longer matches the head (TOCTOU)', async () => {
    const f = await setup();
    await expect(
      recordSubmitterApproval({
        tenantId: f.tenant.id,
        submissionId: f.submissionId,
        approverIdentity: f.submitterEmail,
        actor: f.submitterId,
        reviewedDigest: 'f'.repeat(64), // not the current head digest
      }),
    ).rejects.toMatchObject({ code: 'manifest-digest-mismatch' });
    // No approval recorded.
    expect(await listManifestRevisions(f.tenant.id, f.submissionId)).toHaveLength(1);
  });

  it('the same human cannot approve twice (no inert duplicate revision)', async () => {
    const f = await setup();
    await recordSubmitterApproval({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      approverIdentity: f.submitterEmail,
      actor: f.submitterId,
    });
    await expect(
      recordSubmitterApproval({
        tenantId: f.tenant.id,
        submissionId: f.submissionId,
        approverIdentity: f.submitterEmail,
        actor: f.submitterId,
      }),
    ).rejects.toMatchObject({ code: 'already-approved' });
    expect(await listManifestRevisions(f.tenant.id, f.submissionId)).toHaveLength(2);
  });
});

describe('factory merge gate: consequential modules need two humans', () => {
  it('a T2 module is DENIED on one approval and ALLOWED on two distinct humans', async () => {
    const f = await setup({ tier: 'T2' });
    const secondEmail = await addOperator(f.tenant);

    await recordSubmitterApproval({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      approverIdentity: f.submitterEmail,
      actor: f.submitterId,
    });
    const denied = await executePromotion({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      actor: f.submitterId,
    });
    expect(denied.promoted).toBe(false);
    expect(denied.decision.requiredApprovers).toBe(2);
    expect(denied.decision.approverCount).toBe(1);

    // A second distinct enrolled human approves.
    await recordSubmitterApproval({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      approverIdentity: secondEmail,
      actor: 'op:second',
    });
    const allowed = await executePromotion({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      actor: f.submitterId,
    });
    expect(allowed.promoted).toBe(true);
    expect(allowed.decision.approverCount).toBe(2);
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('merged');
  });
});

describe('factory merge gate: ORACLE ADEQUACY (reconciliation gap #2)', () => {
  // A spec that declares a PAYMENT integration but whose acceptance criteria say
  // nothing about the financial behavior → the payment surface is consequential
  // + uncovered → the oracle is INADEQUATE. Even a T0 module with green gates and
  // an enrolled-human approval must be DENIED, and never promoted.
  const PAYMENT_NO_FINANCIAL_CHECK: FactoryLockedSpec = {
    prd: {
      title: 'Send a thank-you note',
      problemStatement: 'After a booking, customers should get a friendly thank-you message.',
      acceptanceCriteria:
        'A thank-you note is sent within an hour of the booking.\nThe note greets the customer by name.',
      affectedSurface: 'messaging',
      concreteExample: 'Bob books; within an hour Bob gets "Thanks, Bob!".',
      additiveScope: 'a new thank-you module',
      narrative: 'A small courtesy-message module.',
    },
    architecture: {
      overview: 'A module that also charges a small processing fee via Stripe.',
      moduleSurfaces: [
        { name: 'Thank-you note', disposition: 'new', description: 'Composes the message.' },
      ],
      dataModelDeltas: [],
      // Consequential surface with NO covering acceptance criterion.
      integrations: [
        {
          name: 'Stripe payment charge',
          detail: 'Charges a processing fee to the customer card via Stripe.',
        },
      ],
      risks: [],
    },
  };

  it('DENIES a T0 module whose payment surface has no financial-behavior check', async () => {
    const f = await setup({ spec: PAYMENT_NO_FINANCIAL_CHECK });
    await recordSubmitterApproval({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      approverIdentity: f.submitterEmail,
      actor: f.submitterId,
    });

    const result = await executePromotion({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      actor: f.submitterId,
    });
    expect(result.promoted).toBe(false);
    expect(result.decision.allowed).toBe(false);
    expect(result.decision.reasons.some((r) => r.startsWith('oracle-inadequate'))).toBe(true);
    // Still approved, never merged.
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('approved');
    const denied = await listEvents(f.tenant.id, { eventType: 'factory_merge_denied' });
    expect(
      denied.some((e) =>
        (e.payload.reasons as string[]).some((r) => r.startsWith('oracle-inadequate')),
      ),
    ).toBe(true);
  });
});

describe('factory merge gate: auto-merge toggle (both ways)', () => {
  // Exercises the web route's decision at the factory layer: after an approval,
  // promote automatically iff the per-submission toggle is ON.
  async function approveThenMaybeAutoPromote(f: Fixture): Promise<boolean> {
    await recordSubmitterApproval({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      approverIdentity: f.submitterEmail,
      actor: f.submitterId,
    });
    const submission = mustBeDefined(await getSubmission(f.tenant.id, f.submissionId));
    if (submission.autoMerge) {
      const r = await executePromotion({
        tenantId: f.tenant.id,
        submissionId: f.submissionId,
        actor: f.submitterId,
      });
      return r.promoted;
    }
    return false;
  }

  it('OFF (default): approval alone does not merge', async () => {
    const f = await setup();
    const promoted = await approveThenMaybeAutoPromote(f);
    expect(promoted).toBe(false);
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('approved');
  });

  it('ON: approval promotes automatically', async () => {
    const f = await setup();
    await setAutoMerge(f.tenant.id, f.submissionId, true, f.submitterId);
    const promoted = await approveThenMaybeAutoPromote(f);
    expect(promoted).toBe(true);
    expect(mustBeDefined(await getSubmission(f.tenant.id, f.submissionId)).status).toBe('merged');
  });
});

describe('factory merge gate: request changes', () => {
  it('records a feedback review and transitions to changes_requested', async () => {
    const f = await setup();
    const updated = await requestChanges({
      tenantId: f.tenant.id,
      submissionId: f.submissionId,
      feedback: 'The suppression list should also cover email, not just SMS.',
      actor: f.submitterId,
    });
    expect(updated.status).toBe('changes_requested');
    const reviews = await listReviews(f.tenant.id, f.submissionId);
    expect(reviews.some((r) => r.verdict === 'feedback')).toBe(true);
    const feedbackReview = mustBeDefined(reviews.find((r) => r.verdict === 'feedback'));
    expect(feedbackReview.gaps.some((g) => g.ruleId === 'submitter_feedback')).toBe(true);
  });
});
