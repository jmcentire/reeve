// Shard resolver — the shard-agnostic-core seam (topology keystone, per the
// isolation-model decision, kindex c7e598d3e007).
//
// The tenant-scoped persistence paths (`withTenant`, `tenantQuery`) ask this
// module for "the pool for THIS tenant" instead of reaching `getPool()`
// directly. Today every tenant resolves to the single control-plane pool
// (shared shard + RLS). The day a top-tier tenant runs on its own Postgres
// shard, ONLY this resolver changes — the application stays shard-agnostic
// (it never learns that shards exist), so a standalone shard is a
// provisioning change, not a code change. That is the keystone.
//
// The control-plane pool (`getPool()`) also backs system/platform tables that
// are NOT per-tenant business data — observability, `operation_manifest`,
// `alarm_state`, `baton_taint_violations`, `stack_health`, etc. Those callers
// use `getPool()` directly and are intentionally not routed per-tenant; this
// resolver never touches them.

import type { Pool } from 'pg';
import type { TenantId } from '../domain/types.js';
import { getPool } from './pool.js';

// The pool that backs a tenant's business data. Phase 0: the single
// control-plane pool for every tenant (shared shard + RLS). Future: a
// standalone tenant resolves to its own shard pool, looked up (async) from the
// tenant directory — hence the async signature now, so no call site changes
// when sharding lands.
export async function resolveTenantPool(_tenantId: TenantId): Promise<Pool> {
  return getPool();
}

// The control-plane pool — system/platform tables that are not per-tenant
// business data (and, in phase 0, the backing pool for every tenant too).
export function resolveControlPlanePool(): Pool {
  return getPool();
}
