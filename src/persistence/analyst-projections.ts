// Read-only projections the business-analyst agent calls into.
// Pure aggregations: counts, sums, group_by — no PII rendered
// outside the analyst's own scope.
//
// All queries are tenant-scoped via withTenant; no cross-tenant
// leakage is possible. Each projection returns a small, JSON-
// serializable payload the agent can quote directly in its
// answer.
//
// Adding a new projection: write the SQL, give it a small typed
// return shape, then expose a tool in src/agents/business-analyst.ts
// that calls into it. The agent never composes raw SQL; the
// shape of every analytical query is defined here.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

// ============================================================
// Review queue depth: total pending + breakdown by review_class
// ============================================================

export interface QueueDepthBreakdown {
  readonly total: number;
  readonly byReviewClass: Readonly<Record<string, number>>;
  readonly byActionType: Readonly<Record<string, number>>;
}

export async function queueDepth(tenantId: TenantId): Promise<QueueDepthBreakdown> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{
      review_class: string;
      action_type: string;
      c: string;
    }>(
      `SELECT review_class, action_type, count(*)::text AS c
         FROM actions
        WHERE disposition = 'pending'
        GROUP BY review_class, action_type`,
    );
    let total = 0;
    const byReviewClass: Record<string, number> = {};
    const byActionType: Record<string, number> = {};
    for (const row of result.rows) {
      const n = Number(row.c);
      total += n;
      byReviewClass[row.review_class] = (byReviewClass[row.review_class] ?? 0) + n;
      byActionType[row.action_type] = (byActionType[row.action_type] ?? 0) + n;
    }
    return { total, byReviewClass, byActionType };
  });
}

// ============================================================
// Customer count: total + recently-active over the window
// ============================================================

export interface CustomerCounts {
  readonly total: number;
  readonly newWithinDays: number;
  readonly windowDays: number;
}

export async function customerCount(tenantId: TenantId, windowDays = 30): Promise<CustomerCounts> {
  return withTenant(tenantId, async (client) => {
    const totalRes = await client.query<{ c: string }>('SELECT count(*)::text AS c FROM customers');
    const newRes = await client.query<{ c: string }>(
      `SELECT count(*)::text AS c
         FROM customers
        WHERE created_at > now() - ($1::int || ' days')::interval`,
      [windowDays],
    );
    return {
      total: Number(totalRes.rows[0]?.c ?? '0'),
      newWithinDays: Number(newRes.rows[0]?.c ?? '0'),
      windowDays,
    };
  });
}

// ============================================================
// Revenue summary over a window. Sums succeeded payment cents
// and reports refunded cents separately so the operator can see
// gross + net.
// ============================================================

export interface RevenueSummary {
  readonly windowDays: number;
  readonly grossCents: number;
  readonly refundedCents: number;
  readonly netCents: number;
  readonly paymentCount: number;
  readonly currency: string | null;
}

export async function revenueSummary(tenantId: TenantId, windowDays = 30): Promise<RevenueSummary> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{
      gross: string | null;
      refunded: string | null;
      n: string;
      currency: string | null;
    }>(
      // external_payments is bitemporal: every material change closes the
      // current row (valid_until := now()) and inserts a fresh version.
      // Revenue must count ONLY the currently-valid version of each payment;
      // summing across closed versions double-counts every payment that has
      // ever been amended (e.g. a refund landing bumps the version). The
      // `valid_until IS NULL` predicate on BOTH the main aggregate and the
      // currency sub-select restricts the sums to the current view.
      `SELECT
          COALESCE(sum(amount_cents) FILTER (WHERE status = 'succeeded'), 0)::text AS gross,
          COALESCE(sum(refunded_amount_cents) FILTER (WHERE status IN ('refunded', 'partially_refunded', 'succeeded')), 0)::text AS refunded,
          count(*) FILTER (WHERE status = 'succeeded')::text AS n,
          (SELECT currency FROM external_payments
            WHERE occurred_at > now() - ($1::int || ' days')::interval
              AND status = 'succeeded'
              AND valid_until IS NULL
            ORDER BY occurred_at DESC LIMIT 1) AS currency
         FROM external_payments
        WHERE occurred_at > now() - ($1::int || ' days')::interval
          AND valid_until IS NULL`,
      [windowDays],
    );
    const row = result.rows[0];
    const gross = Number(row?.gross ?? '0');
    const refunded = Number(row?.refunded ?? '0');
    return {
      windowDays,
      grossCents: gross,
      refundedCents: refunded,
      netCents: gross - refunded,
      paymentCount: Number(row?.n ?? '0'),
      currency: row?.currency ?? null,
    };
  });
}

// ============================================================
// Open tickets: count by priority + the operationally-pressing
// (open + in_progress) bucket. Done / cancelled excluded.
// ============================================================

export interface OpenTicketsSummary {
  readonly total: number;
  readonly byPriority: Readonly<Record<string, number>>;
}

export async function openTicketsSummary(tenantId: TenantId): Promise<OpenTicketsSummary> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ priority: string; c: string }>(
      `SELECT priority, count(*)::text AS c
         FROM tickets
        WHERE status IN ('open', 'in_progress')
        GROUP BY priority`,
    );
    let total = 0;
    const byPriority: Record<string, number> = {};
    for (const row of result.rows) {
      const n = Number(row.c);
      total += n;
      byPriority[row.priority] = n;
    }
    return { total, byPriority };
  });
}

// ============================================================
// Action throughput by disposition over the window. Drives the
// "what is our agent actually doing?" view: how many proposals
// in the last week, what fraction approved vs edited vs rejected.
// ============================================================

export interface ActionThroughput {
  readonly windowDays: number;
  readonly total: number;
  readonly byDisposition: Readonly<Record<string, number>>;
}

export async function actionThroughput(
  tenantId: TenantId,
  windowDays = 7,
): Promise<ActionThroughput> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ disposition: string; c: string }>(
      `SELECT disposition, count(*)::text AS c
         FROM actions
        WHERE created_at > now() - ($1::int || ' days')::interval
        GROUP BY disposition`,
      [windowDays],
    );
    let total = 0;
    const byDisposition: Record<string, number> = {};
    for (const row of result.rows) {
      const n = Number(row.c);
      total += n;
      byDisposition[row.disposition] = n;
    }
    return { windowDays, total, byDisposition };
  });
}
