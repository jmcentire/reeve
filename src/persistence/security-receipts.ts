// Tamper-evident DB-level security receipts (GAP-F-016) — PURE helpers.
//
// When a tenant-scoped query is REFUSED by the database — an RLS policy
// violation (SQLSTATE 42501), the fail-closed app_current_tenant_id() guard
// (P0001), or a WITH CHECK / constraint rejection (23514) — the write does
// not happen, which is correct. But before this, the refusal left no
// trace: a cross-tenant probe that RLS blocked was invisible in the audit
// chain. withTenant's catch now records a
// `security.tenant_isolation_violation` event (into the same append-only,
// hash-chained events log) capturing the attempted tenant, actor, table,
// and SQLSTATE, so the attempt itself is auditable even though it produced
// no data change.
//
// This module is intentionally PURE (no ./events import): it detects the
// SQLSTATE and builds the event payload. events.ts owns the emit by
// registering a TenantIsolationSink that withTenant's catch invokes, so
// there is no security-receipts → events → tenant-context import cycle.

import {
  TENANT_ISOLATION_VIOLATION_EVENT,
  isTenantIsolationSqlState,
} from '../domain/security-events.js';

// Pull a pg error's SQLSTATE + best-effort table/constraint context.
interface PgErrorish {
  readonly code?: string;
  readonly table?: string;
  readonly constraint?: string;
  readonly schema?: string;
  readonly message?: string;
}

function asPgError(err: unknown): PgErrorish {
  if (err && typeof err === 'object') return err as PgErrorish;
  return {};
}

// Re-entrancy guard. The emit path appends via withTenant→appendEvent; if
// THAT append also hits the tenant guard, withTenant's catch would build
// another receipt → unbounded recursion. While a receipt emit is in flight
// we report no isolation error so the inner append's failure is swallowed
// (best-effort) and propagated. Set/cleared by markEmittingReceipt.
let emittingReceipt = false;

export function markEmittingReceipt(on: boolean): void {
  emittingReceipt = on;
}

// True iff this error is a tenant-isolation / policy DB rejection that
// warrants a tamper-evident receipt. Returns false while a receipt is
// already being emitted (recursion guard).
export function isTenantIsolationError(err: unknown): boolean {
  if (emittingReceipt) return false;
  return isTenantIsolationSqlState(asPgError(err).code);
}

export interface TenantIsolationReceipt {
  readonly eventType: typeof TENANT_ISOLATION_VIOLATION_EVENT;
  readonly actor: string;
  readonly payload: Record<string, unknown>;
}

// Build the receipt event args from the rejection. Pure — no I/O. The DB
// message is not customer content; it names the policy/table.
export function buildTenantIsolationReceipt(args: {
  readonly tenantId: string;
  readonly actor: string;
  readonly err: unknown;
  readonly operation?: string;
}): TenantIsolationReceipt {
  const pgErr = asPgError(args.err);
  return {
    eventType: TENANT_ISOLATION_VIOLATION_EVENT,
    actor: args.actor,
    payload: {
      sqlstate: pgErr.code ?? null,
      attempted_tenant_id: args.tenantId,
      attempted_table: pgErr.table ?? null,
      attempted_constraint: pgErr.constraint ?? null,
      attempted_schema: pgErr.schema ?? null,
      operation: args.operation ?? null,
      db_message: pgErr.message ?? null,
    },
  };
}
