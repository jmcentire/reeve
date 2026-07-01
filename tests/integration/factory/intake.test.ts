// Integration tests for software-factory intake persistence + the
// comprehensiveness loop (plan 06, Phase 1). Real Postgres, no DB mocks.
//
// Asserts:
//   * a submission persists under tenant context with an atomic audit trail
//     (emitEventIn in the same transaction — proven via the hash chain);
//   * RLS isolation — a second tenant cannot see the first tenant's submission;
//   * the loop transitions a comprehensive submission to 'comprehensive';
//   * the loop emits a needs_info info-request after the round cap with
//     unresolved gaps and sets status 'needs_info'.

import { afterAll, describe, expect, it } from 'vitest';
import {
  MAX_AUTONOMOUS_ROUNDS,
  runComprehensivenessRound,
} from '../../../src/factory/comprehensiveness-loop.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { verifyEventChain } from '../../../src/persistence/event-chain.js';
import { listEvents } from '../../../src/persistence/events.js';
import {
  countReviews,
  createSubmission,
  getSubmission,
  listInfoRequests,
  listReviews,
} from '../../../src/persistence/factory-submissions.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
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

const SUBSTANTIVE = {
  problemStatement:
    'Customers who reply STOP still receive outbound messages today, a compliance gap.',
  acceptanceCriteria: 'A customer who replies STOP is suppressed within one message cycle, always.',
  affectedSurface: 'the outbound SMS shipper',
  concreteExample: 'A customer texts STOP at nine and still receives a reminder at nine oh five.',
  additiveScope:
    'Add a new suppression-list module and a shipper pre-send check; no core files change.',
} as const;

describe('factory intake persistence', () => {
  it('persists a submission with an atomic audit trail (same-tx emitEventIn)', async () => {
    const tenant = await createTestTenant('factory');
    const submission = await createSubmission(tenant.id, {
      kind: 'feature_request',
      title: 'Add SMS opt-out handling',
      submittedBy: 'op-1',
      ...SUBSTANTIVE,
    });

    const fetched = mustBeDefined(await getSubmission(tenant.id, submission.id));
    expect(fetched.id).toBe(submission.id);
    expect(fetched.status).toBe('intake');

    const events = await listEvents(tenant.id, { eventType: 'factory_submission_created' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.submissionId).toBe(submission.id);

    // The audit row shares the mutation's transaction, so the tenant hash
    // chain verifies intact — evidence the event was NOT written on a
    // separate connection.
    const chain = await verifyEventChain(tenant.id);
    expect(chain.tamperedAtEventId).toBeNull();
  });

  it("a second tenant cannot see the first tenant's submission (RLS)", async () => {
    const tenantA = await createTestTenant('factory-a');
    const tenantB = await createTestTenant('factory-b');
    const submission = await createSubmission(tenantA.id, {
      kind: 'spec',
      title: 'A-only submission',
      ...SUBSTANTIVE,
    });

    // Scoped read from B returns nothing.
    expect(await getSubmission(tenantB.id, submission.id)).toBeNull();

    // Direct RLS check: under tenant B's context, A's row is invisible.
    const countInB = await withTenant(tenantB.id, async (client) => {
      const r = await client.query<{ c: string }>(
        'SELECT count(*)::text AS c FROM factory_submissions WHERE id = $1',
        [submission.id],
      );
      return Number(r.rows[0]?.c ?? '0');
    });
    expect(countInB).toBe(0);
  });
});

describe('comprehensiveness loop', () => {
  it('transitions a comprehensive submission to comprehensive in one round', async () => {
    const tenant = await createTestTenant('factory-ok');
    const submission = await createSubmission(tenant.id, {
      kind: 'feature_request',
      title: 'Complete submission',
      ...SUBSTANTIVE,
    });

    const outcome = await runComprehensivenessRound(tenant.id, submission.id);
    expect(outcome.verdict).toBe('comprehensive');
    expect(outcome.round).toBe(1);

    expect(mustBeDefined(await getSubmission(tenant.id, submission.id)).status).toBe(
      'comprehensive',
    );
    const reviews = await listReviews(tenant.id, submission.id);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.verdict).toBe('comprehensive');
    expect(await listInfoRequests(tenant.id, submission.id)).toHaveLength(0);
  });

  it('emits a needs_info info-request after the round cap with unresolved gaps', async () => {
    const tenant = await createTestTenant('factory-gap');
    // Insubstantial: only a kind + a bare title, no structured fields.
    const submission = await createSubmission(tenant.id, {
      kind: 'feature_request',
      title: 'x',
    });

    // Walk the rounds up to the cap; the same incomplete state each round.
    for (let i = 1; i < MAX_AUTONOMOUS_ROUNDS; i += 1) {
      const mid = await runComprehensivenessRound(tenant.id, submission.id);
      expect(mid.verdict).toBe('needs_info');
      expect(mid.infoRequested).toBe(false);
    }

    const capped = await runComprehensivenessRound(tenant.id, submission.id);
    expect(capped.round).toBe(MAX_AUTONOMOUS_ROUNDS);
    expect(capped.verdict).toBe('needs_info');
    expect(capped.infoRequested).toBe(true);
    expect(capped.gaps.length).toBeGreaterThan(0);

    // Status escalated; a structured info-request exists with one question per gap.
    expect(mustBeDefined(await getSubmission(tenant.id, submission.id)).status).toBe('needs_info');
    expect(await countReviews(tenant.id, submission.id)).toBe(MAX_AUTONOMOUS_ROUNDS);
    const infoRequests = await listInfoRequests(tenant.id, submission.id);
    expect(infoRequests).toHaveLength(1);
    expect(mustBeDefined(infoRequests[0]).questions.length).toBe(capped.gaps.length);

    // A needs_info info_request event was audited.
    const events = await listEvents(tenant.id, { eventType: 'factory_info_requested' });
    expect(events).toHaveLength(1);
  });
});
