import { describe, expect, it } from 'vitest';
import {
  authorityPayloadHash,
  buildAuthorityReceiptPayload,
} from '../../src/persistence/authority-receipts.js';

describe('authority receipts', () => {
  it('hashes canonical action payloads deterministically and detects changes', () => {
    const left = authorityPayloadHash('send_email_reply', {
      subject: 'Hello',
      nested: { b: 2, a: 1 },
    });
    const reordered = authorityPayloadHash('send_email_reply', {
      nested: { a: 1, b: 2 },
      subject: 'Hello',
    });
    const edited = authorityPayloadHash('send_email_reply', {
      nested: { a: 1, b: 2 },
      subject: 'Edited',
    });

    expect(left).toBe(reordered);
    expect(left).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(edited).not.toBe(left);
  });

  it('keeps capability metadata distinct from vendor execution evidence', () => {
    expect(
      buildAuthorityReceiptPayload({
        tenantId: 'tenant-test' as never,
        actionId: 'action-test',
        actionType: 'book_appointment',
        payload: { startsAt: '2026-08-01T18:00:00.000Z' },
        boundary: 'proposal',
        decision: 'ALLOWED',
        source: 'signet_preflight',
        capabilityClassification: 'deferred',
        requiredCapabilities: [],
        deferredActionType: 'sync_booking_to_fsm',
        deferredRequiredCapabilities: ['housecallpro/api_key'],
      }),
    ).toMatchObject({
      boundary: 'proposal',
      decision: 'ALLOWED',
      capability_classification: 'deferred',
      required_capabilities: [],
      deferred_action_type: 'sync_booking_to_fsm',
      deferred_required_capabilities: ['housecallpro/api_key'],
    });
  });
});
