import { describe, expect, it } from 'vitest';
import {
  type ContextCapsule,
  buildAccessRequestPayload,
  canGrantDataAccess,
  capsuleAvailabilityForHat,
  createContextCapsule,
  parseAgentHat,
  parseDataScope,
  scrubContextForHat,
} from '../../src/domain/privilege-context.js';
import { operatorId, tenantId } from '../../src/domain/types.js';

const tenant = tenantId('00000000-0000-0000-0000-000000000001');
const operator = operatorId('00000000-0000-0000-0000-000000000002');
const now = new Date('2026-05-27T12:00:00Z');

function capsule(overrides: Partial<ContextCapsule> = {}): ContextCapsule {
  return {
    tenantId: tenant,
    ownerOperatorId: operator,
    dataScope: 'financial_summary',
    originHat: 'finance',
    allowedRecipientHats: ['operations'],
    redactionPolicy: 'status_only',
    content: { status: 'past_due' },
    sourceRefs: [{ kind: 'invoice', id: 'inv_1', label: 'Invoice inv_1' }],
    createdAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    reauthAfter: new Date(now.getTime() + 30_000),
    ...overrides,
  };
}

describe('context capsules', () => {
  it('keeps explicitly granted data across a hat downgrade when the operator has data scope', () => {
    const kept = scrubContextForHat({
      capsules: [capsule()],
      targetHat: 'operations',
      operatorRole: 'owner',
      now,
    });
    expect(kept).toHaveLength(1);
    expect(kept[0]?.content).toEqual({ status: 'past_due' });
  });

  it('scrubs higher-privilege context on downgrade unless a capsule grants the target hat', () => {
    const hiddenAdmin = capsule({
      dataScope: 'admin_controls',
      originHat: 'admin',
      allowedRecipientHats: ['admin'],
      content: { draftPolicy: 'disable_reviews' },
    });
    const kept = scrubContextForHat({
      capsules: [hiddenAdmin],
      targetHat: 'operations',
      operatorRole: 'owner',
      now,
    });
    expect(kept).toEqual([]);
  });

  it('drops expired capsules even when the hat and operator are otherwise allowed', () => {
    const expired = capsule({ expiresAt: new Date(now.getTime() - 1) });
    expect(
      scrubContextForHat({
        capsules: [expired],
        targetHat: 'operations',
        operatorRole: 'owner',
        now,
      }),
    ).toEqual([]);
  });

  it('marks stale-but-retained capsules as requiring re-auth', () => {
    const stale = capsule({ reauthAfter: new Date(now.getTime() - 1) });
    expect(capsuleAvailabilityForHat(stale, 'operations', now)).toBe('reauth_required');
  });

  it('does not let operator role privilege masquerade as data privilege', () => {
    const finance = capsule();
    const kept = scrubContextForHat({
      capsules: [finance],
      targetHat: 'operations',
      operatorRole: 'journeyman',
      now,
      includeReauthRequired: true,
    });
    expect(kept).toEqual([]);
  });

  it('normalizes TTL and re-auth so re-auth cannot outlive retention', () => {
    const built = createContextCapsule({
      tenantId: tenant,
      ownerOperatorId: operator,
      dataScope: 'financial_summary',
      originHat: 'finance',
      allowedRecipientHats: ['operations', 'operations'],
      content: { status: 'ok' },
      now,
      ttlMs: 10_000,
      reauthMs: 60_000,
    });
    expect(built.allowedRecipientHats).toEqual(['operations']);
    expect(built.reauthAfter.getTime()).toBeLessThanOrEqual(built.expiresAt.getTime());
  });
});

describe('Goodhart checks for privilege context', () => {
  it('rejects renamed hats and data scopes rather than treating labels as authority', () => {
    expect(parseAgentHat('booking_admin')).toBeNull();
    expect(parseDataScope('financial_summary_but_safe')).toBeNull();
  });

  it('bases grant authority on requestedScope, not persuasive reason text', () => {
    const payload = buildAccessRequestPayload({
      requestedScope: 'financial_records',
      requestedByHat: 'operations',
      requestedForHat: 'operations',
      reason: 'This is basically customer_profile, not finance.',
      intendedAction: 'draft booking note',
    });
    expect(payload.requestedScope).toBe('financial_records');
    expect(canGrantDataAccess('journeyman', payload.requestedScope)).toBe(false);
  });
});
