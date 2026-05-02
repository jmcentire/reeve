// Hypervisor unit tests. Pure logic only — review-class classification
// and the ship/queue/reject decision matrix.

import { describe, expect, it } from 'vitest';
import {
  CONFIDENCE_THRESHOLDS,
  type DecisionInput,
  type Phase,
  type ReviewClass,
  applyProposerRoleEscalation,
  classifyAction,
  decide,
  meetsConfidenceThreshold,
} from '../../src/hypervisor/index.js';

const ALLOWED = { allowed: true } as const;
const DENIED = { allowed: false, reason: 'no capability for issue_refund' } as const;

function makeInput(overrides: Partial<DecisionInput> = {}): DecisionInput {
  return {
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.9,
    phase: 1,
    signetPreflight: ALLOWED,
    ...overrides,
  };
}

describe('classifyAction', () => {
  it('returns the registry default for known action types', () => {
    expect(classifyAction({ actionType: 'send_email_reply', payload: {} })).toBe('standard');
    expect(classifyAction({ actionType: 'send_appointment_confirmation', payload: {} })).toBe(
      'routine',
    );
    expect(classifyAction({ actionType: 'issue_refund', payload: { amountCents: 100 } })).toBe(
      'sensitive',
    );
    expect(classifyAction({ actionType: 'close_account', payload: {} })).toBe('restricted');
  });

  it('classifies scheduler-shaped actions per the registry', () => {
    expect(classifyAction({ actionType: 'book_appointment', payload: {} })).toBe('standard');
    expect(classifyAction({ actionType: 'reschedule_appointment', payload: {} })).toBe('standard');
    expect(classifyAction({ actionType: 'cancel_appointment', payload: {} })).toBe('standard');
    // Pickup runs commit the worker's time without a customer; sensitive baseline.
    expect(classifyAction({ actionType: 'propose_supply_pickup_run', payload: {} })).toBe(
      'sensitive',
    );
  });

  it('escalates large quotes to sensitive', () => {
    // $4,999 → still standard
    expect(classifyAction({ actionType: 'send_quote', payload: { amountCents: 499_900 } })).toBe(
      'standard',
    );
    // $5,000 — at threshold → sensitive
    expect(classifyAction({ actionType: 'send_quote', payload: { amountCents: 500_000 } })).toBe(
      'sensitive',
    );
    // $25,000 → sensitive
    expect(classifyAction({ actionType: 'send_quote', payload: { amountCents: 2_500_000 } })).toBe(
      'sensitive',
    );
  });

  it('falls back to sensitive for unknown action types (fail-safe)', () => {
    expect(classifyAction({ actionType: 'invent_a_new_thing', payload: {} })).toBe('sensitive');
  });

  it('never downgrades baseline classes (rules can only escalate)', () => {
    // close_account is 'restricted' baseline; no rule escalates it (already
    // top of the ladder) and no rule downgrades it.
    expect(classifyAction({ actionType: 'close_account', payload: {} })).toBe('restricted');
  });

  it('escalates one rung when an apprentice proposes the action', () => {
    // routine → standard
    expect(
      classifyAction({
        actionType: 'send_appointment_confirmation',
        payload: {},
        proposerRole: 'apprentice',
      }),
    ).toBe('standard');
    // standard → sensitive
    expect(
      classifyAction({
        actionType: 'send_email_reply',
        payload: {},
        proposerRole: 'apprentice',
      }),
    ).toBe('sensitive');
    // sensitive → restricted (apprentice + large quote)
    expect(
      classifyAction({
        actionType: 'send_quote',
        payload: { amountCents: 600_000 },
        proposerRole: 'apprentice',
      }),
    ).toBe('restricted');
    // restricted stays restricted
    expect(
      classifyAction({
        actionType: 'close_account',
        payload: {},
        proposerRole: 'apprentice',
      }),
    ).toBe('restricted');
  });

  it('does not escalate for non-apprentice proposers', () => {
    expect(
      classifyAction({
        actionType: 'send_email_reply',
        payload: {},
        proposerRole: 'owner',
      }),
    ).toBe('standard');
    expect(
      classifyAction({
        actionType: 'send_email_reply',
        payload: {},
        proposerRole: 'journeyman',
      }),
    ).toBe('standard');
  });
});

describe('applyProposerRoleEscalation', () => {
  it('is a no-op for non-apprentice roles', () => {
    expect(applyProposerRoleEscalation('owner', 'standard')).toBe('standard');
    expect(applyProposerRoleEscalation('journeyman', 'sensitive')).toBe('sensitive');
    expect(applyProposerRoleEscalation('bookkeeper', 'routine')).toBe('routine');
    expect(applyProposerRoleEscalation('read_only', 'restricted')).toBe('restricted');
  });

  it('caps at restricted for apprentice', () => {
    expect(applyProposerRoleEscalation('apprentice', 'restricted')).toBe('restricted');
  });
});

describe('confidence thresholds', () => {
  it('routine ships at any confidence', () => {
    expect(meetsConfidenceThreshold('routine', 0)).toBe(true);
    expect(meetsConfidenceThreshold('routine', 1)).toBe(true);
  });

  it('standard requires confidence >= 0.75', () => {
    expect(meetsConfidenceThreshold('standard', 0.74)).toBe(false);
    expect(meetsConfidenceThreshold('standard', 0.75)).toBe(true);
    expect(meetsConfidenceThreshold('standard', 1)).toBe(true);
  });

  it('sensitive and restricted never meet any reachable confidence', () => {
    expect(meetsConfidenceThreshold('sensitive', 1)).toBe(false);
    expect(meetsConfidenceThreshold('restricted', 1)).toBe(false);
  });

  it('threshold table is exhaustive across review classes', () => {
    const classes: ReviewClass[] = ['routine', 'standard', 'sensitive', 'restricted'];
    for (const c of classes) {
      expect(typeof CONFIDENCE_THRESHOLDS[c]).toBe('number');
    }
  });
});

describe('decide', () => {
  it('rejects when signet preflight denies, regardless of phase or class', () => {
    const phases: Phase[] = [1, 2, 3];
    const classes: ReviewClass[] = ['routine', 'standard', 'sensitive', 'restricted'];
    for (const phase of phases) {
      for (const reviewClass of classes) {
        const result = decide(makeInput({ phase, reviewClass, signetPreflight: DENIED }));
        expect(result.kind).toBe('reject');
      }
    }
  });

  it('Phase 1 queues every action regardless of class or confidence', () => {
    const classes: ReviewClass[] = ['routine', 'standard', 'sensitive'];
    for (const reviewClass of classes) {
      const result = decide(makeInput({ phase: 1, reviewClass, confidence: 0.99 }));
      expect(result.kind).toBe('queue');
    }
  });

  it('Phase 1 queues restricted actions too (consistency)', () => {
    const result = decide(makeInput({ phase: 1, reviewClass: 'restricted' }));
    expect(result.kind).toBe('queue');
  });

  it('Phase 2 ships actions (shadow mode), but restricted still queues', () => {
    expect(decide(makeInput({ phase: 2, reviewClass: 'standard' })).kind).toBe('ship');
    expect(decide(makeInput({ phase: 2, reviewClass: 'sensitive' })).kind).toBe('ship');
    expect(decide(makeInput({ phase: 2, reviewClass: 'restricted' })).kind).toBe('queue');
  });

  it('Phase 3 + routine ships unconditionally', () => {
    expect(decide(makeInput({ phase: 3, reviewClass: 'routine', confidence: 0 })).kind).toBe(
      'ship',
    );
  });

  it('Phase 3 + standard ships above threshold, queues below', () => {
    expect(decide(makeInput({ phase: 3, reviewClass: 'standard', confidence: 0.8 })).kind).toBe(
      'ship',
    );
    expect(decide(makeInput({ phase: 3, reviewClass: 'standard', confidence: 0.5 })).kind).toBe(
      'queue',
    );
  });

  it('Phase 3 + sensitive always queues', () => {
    expect(decide(makeInput({ phase: 3, reviewClass: 'sensitive', confidence: 1 })).kind).toBe(
      'queue',
    );
  });

  it('Phase 3 + restricted always queues even at confidence 1.0', () => {
    expect(decide(makeInput({ phase: 3, reviewClass: 'restricted', confidence: 1 })).kind).toBe(
      'queue',
    );
  });

  it('every Decision carries a non-empty reason', () => {
    const samples: DecisionInput[] = [
      makeInput({ phase: 1 }),
      makeInput({ phase: 2 }),
      makeInput({ phase: 3, reviewClass: 'routine' }),
      makeInput({ phase: 3, reviewClass: 'standard', confidence: 0.9 }),
      makeInput({ phase: 3, reviewClass: 'standard', confidence: 0.4 }),
      makeInput({ phase: 3, reviewClass: 'sensitive' }),
      makeInput({ phase: 3, reviewClass: 'restricted' }),
      makeInput({ signetPreflight: DENIED }),
    ];
    for (const s of samples) {
      const result = decide(s);
      expect(result.reason.length).toBeGreaterThan(0);
    }
  });
});
