// Topology phase 0 — the shard-agnostic resolver seam is a no-op today: every
// tenant, and the control plane, resolve to the single control-plane pool. This
// pins the behavior-preserving contract (the day sharding lands, ONLY the
// resolver changes; call sites and this expectation for shared-tier tenants
// stay put). Behavioral isolation is covered by the multi-tenant containment
// integration suite, which still passes unchanged after routing withTenant
// through the resolver.

import { describe, expect, it } from 'vitest';
import { tenantId } from '../../src/domain/types.js';
import { getPool } from '../../src/persistence/pool.js';
import {
  resolveControlPlanePool,
  resolveTenantPool,
} from '../../src/persistence/shard-resolver.js';

describe('shard resolver (topology phase 0 — shard-agnostic seam)', () => {
  it('resolveControlPlanePool returns the single control-plane pool', () => {
    expect(resolveControlPlanePool()).toBe(getPool());
  });

  it('resolveTenantPool returns the control-plane pool for every tenant (shared shard)', async () => {
    const a = await resolveTenantPool(tenantId('11111111-1111-1111-1111-111111111111'));
    const b = await resolveTenantPool(tenantId('22222222-2222-2222-2222-222222222222'));
    expect(a).toBe(getPool());
    expect(b).toBe(getPool());
    expect(a).toBe(b);
  });
});
