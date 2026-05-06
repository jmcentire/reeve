import { describe, expect, it } from 'vitest';
import {
  REEVE_KILL_CONDITIONS,
  toScramConditionPayload,
} from '../../src/observability/scram/client.js';

describe('Scram client', () => {
  it('adapts Reeve conditions to Scram API payloads', () => {
    const payloads = REEVE_KILL_CONDITIONS.map(toScramConditionPayload);

    expect(payloads).toEqual([
      expect.objectContaining({
        id: 'reeve.cross-tenant-lateral-movement',
        registered_by: 'reeve',
        action: { kind: 'tenant-quarantine', config: {} },
        auto_fire: false,
        requires_two_person: false,
        live: false,
      }),
      expect.objectContaining({
        id: 'reeve.audit-chain-integrity-break',
        registered_by: 'reeve',
        action: { kind: 'global-readonly', config: {} },
        auto_fire: false,
        requires_two_person: true,
        live: false,
      }),
      expect.objectContaining({
        id: 'reeve.emergency-readonly-on-pg-down',
        registered_by: 'reeve',
        action: { kind: 'global-readonly', config: {} },
        auto_fire: false,
        requires_two_person: true,
        live: false,
      }),
    ]);
  });
});
