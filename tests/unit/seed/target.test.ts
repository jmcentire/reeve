// The shard-agnostic target seam (plan 04, Phase 2 KEYSTONE). Two things must
// hold: the DEFAULT resolver is literally shard-resolver.resolveTenantPool (so
// the seed driver routes through the one place shard/key knowledge ever lives),
// and makeTenantTarget threads an injected resolver by tenant id (so a future
// per-shard resolver plugs in without touching generators).

import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import { resolveTenantPool } from '../../../src/persistence/shard-resolver.js';
import { defaultTargetResolver, makeTenantTarget } from '../../../src/seed/types.js';

describe('TargetResolver seam', () => {
  it('defaultTargetResolver IS shard-resolver.resolveTenantPool (the unification)', () => {
    expect(defaultTargetResolver).toBe(resolveTenantPool);
  });

  it('makeTenantTarget routes resolve() through the injected resolver, by tenant id', async () => {
    const fakePool = { marker: 'fake' } as unknown as Pool;
    let seen: TenantId | undefined;
    const target = makeTenantTarget('tenant-123' as TenantId, async (id) => {
      seen = id;
      return fakePool;
    });
    expect(target.tenantId).toBe('tenant-123');
    const pool = await target.resolve();
    expect(seen).toBe('tenant-123');
    expect(pool).toBe(fakePool);
  });

  it('defaults to the shard-agnostic resolver when none is injected', () => {
    // Not invoked (that would build a real pg.Pool); the default's identity is
    // asserted above. Confirm the target is well-formed.
    const target = makeTenantTarget('tenant-abc' as TenantId);
    expect(target.tenantId).toBe('tenant-abc');
    expect(typeof target.resolve).toBe('function');
  });
});
