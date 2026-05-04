// Sentinel — production attribution via PACT keys (#93). Unit tests
// for the AsyncLocalStorage scope, error stamping, and the log mixin.

import { describe, expect, it } from 'vitest';
import {
  enrichErrorWithPact,
  getCurrentPactKey,
  pactKeyOf,
  pactLogMixin,
  withPactKey,
  withPactKeySync,
} from '../../src/observability/sentinel.ts';

describe('withPactKey', () => {
  it('makes the key visible inside the scope and unbinds after', async () => {
    expect(getCurrentPactKey()).toBeUndefined();
    await withPactKey('src_agents_receptionist', async () => {
      expect(getCurrentPactKey()).toBe('src_agents_receptionist');
    });
    expect(getCurrentPactKey()).toBeUndefined();
  });

  it('nested scopes shadow the outer one (innermost wins)', async () => {
    await withPactKey('outer', async () => {
      expect(getCurrentPactKey()).toBe('outer');
      await withPactKey('inner', async () => {
        expect(getCurrentPactKey()).toBe('inner');
      });
      expect(getCurrentPactKey()).toBe('outer');
    });
  });

  it('unbinds the key after a thrown error', async () => {
    await expect(
      withPactKey('src_agents_operator', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(getCurrentPactKey()).toBeUndefined();
  });

  it('propagates the key across awaits inside the scope', async () => {
    await withPactKey('src_jobs_outbound-action', async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(getCurrentPactKey()).toBe('src_jobs_outbound-action');
    });
  });
});

describe('withPactKeySync', () => {
  it('runs synchronous code with the scope set', () => {
    const result = withPactKeySync('sync_scope', () => getCurrentPactKey());
    expect(result).toBe('sync_scope');
    expect(getCurrentPactKey()).toBeUndefined();
  });
});

describe('enrichErrorWithPact + pactKeyOf', () => {
  it('stamps the active key onto an Error caught inside the scope', async () => {
    let captured: unknown;
    try {
      await withPactKey('src_agents_scheduler', async () => {
        try {
          throw new Error('scheduling failed');
        } catch (e) {
          // Enrich must happen inside the scope; re-throwing past
          // withPactKey unbinds the storage before the outer catch.
          enrichErrorWithPact(e);
          throw e;
        }
      });
    } catch (err) {
      captured = err;
    }
    expect(pactKeyOf(captured)).toBe('src_agents_scheduler');
  });

  it('returns undefined for non-Error values', () => {
    expect(pactKeyOf('not an error')).toBeUndefined();
    expect(pactKeyOf(null)).toBeUndefined();
    expect(pactKeyOf(undefined)).toBeUndefined();
    expect(pactKeyOf({ message: 'plain object' })).toBeUndefined();
  });

  it('preserves the original (innermost) key when re-stamped', async () => {
    let err: Error | null = null;
    await withPactKey('outer', async () => {
      try {
        await withPactKey('inner', async () => {
          const e = new Error('boom');
          enrichErrorWithPact(e);
          throw e;
        });
      } catch (caught) {
        err = caught as Error;
      }
    });
    // Re-stamp at the outer scope; symbol property is configurable
    // but the function is documented to be a no-op when already set.
    enrichErrorWithPact(err);
    expect(pactKeyOf(err)).toBe('inner');
  });

  it('does nothing when no scope is active', () => {
    const err = new Error('outside any scope');
    enrichErrorWithPact(err);
    expect(pactKeyOf(err)).toBeUndefined();
  });
});

describe('pactLogMixin', () => {
  it('returns an empty object when no scope is active', () => {
    expect(pactLogMixin()).toEqual({});
  });

  it('returns { pact_key } inside a scope', async () => {
    await withPactKey('src_persistence_events', async () => {
      expect(pactLogMixin()).toEqual({ pact_key: 'src_persistence_events' });
    });
  });
});
