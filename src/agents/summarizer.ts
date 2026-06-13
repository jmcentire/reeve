// Morning summarizer. v0 is a pure data aggregator — no LLM round trip.
// It collects the metrics that matter for "where do things stand at the
// start of my day?" and renders them as plain text. An LLM-polished
// variant can layer on top once the design partner has 30+ days of
// real signal to teach it what's worth highlighting.
//
// Pure function over data: tests just assert on the produced text +
// metrics shape. The cycle handler in jobs/morning-summary.ts owns the
// I/O (read counts, append chat turn, send email).

import { registerRole } from '../domain/role-catalog.js';
import type { TenantId } from '../domain/types.js';
import { listPendingActions } from '../persistence/actions.js';
import { withTenant } from '../persistence/tenant-context.js';
import { listTenantPolicies } from '../persistence/tenant-policies.js';

// The summarizer is a pure data aggregator with no LLM tool calls and
// no proposed actions. Catalog entry exists for completeness so the
// "what roles does reeve have?" inventory is exhaustive.
registerRole({
  id: 'summarizer',
  privilegeClass: 'doer',
  directability: 'subsystem',
  description:
    'Builds the morning summary an operator reads at the start of their day: pending action count, new messages since yesterday, active customers in the last week, active tenant policies. Pure data aggregation in v0; LLM polish layers on top once the design partner has enough signal to teach it what matters.',
  tools: [],
  actions: [],
  constraints: [
    {
      description:
        'Read-only across the tenant. Never mutates customer-facing state; never proposes actions.',
      enforcement: 'role_permission',
    },
  ],
});

export interface MorningSummaryMetrics {
  readonly pendingActions: number;
  readonly newMessagesSinceYesterday: number;
  readonly activeCustomersLast7Days: number;
  readonly activePolicies: readonly string[];
}

export interface MorningSummary {
  readonly bodyText: string;
  readonly metrics: MorningSummaryMetrics;
}

export interface BuildSummaryArgs {
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly operatorDisplayName: string;
  readonly localDate: string;
  // Cutoff for "new messages since yesterday" — passed in so the cycle
  // can be deterministic and the test can pin time. Conventionally
  // 24 hours before now in the operator's local time.
  readonly newMessagesSince: Date;
  // Cutoff for "active customers last 7 days".
  readonly activeCustomersSince: Date;
}

export async function buildMorningSummary(args: BuildSummaryArgs): Promise<MorningSummary> {
  const pending = await listPendingActions(args.tenantId, { limit: 1000 });
  const messagesYesterday = await countNewMessagesSince(args.tenantId, args.newMessagesSince);
  const activeCustomers = await countActiveCustomersSince(args.tenantId, args.activeCustomersSince);
  const policies = await listTenantPolicies(args.tenantId);
  const activePolicyKeys = policies.filter((p) => isPolicyEnabled(p.value)).map((p) => p.key);

  const metrics: MorningSummaryMetrics = {
    pendingActions: pending.length,
    newMessagesSinceYesterday: messagesYesterday,
    activeCustomersLast7Days: activeCustomers,
    activePolicies: activePolicyKeys,
  };

  return {
    bodyText: renderMorningSummaryText({
      operatorDisplayName: args.operatorDisplayName,
      tenantName: args.tenantName,
      localDate: args.localDate,
      metrics,
    }),
    metrics,
  };
}

interface RenderArgs {
  readonly operatorDisplayName: string;
  readonly tenantName: string;
  readonly localDate: string;
  readonly metrics: MorningSummaryMetrics;
}

export function renderMorningSummaryText(args: RenderArgs): string {
  const { metrics } = args;
  const lines: string[] = [];
  lines.push(`Good morning, ${args.operatorDisplayName}.`);
  lines.push('');
  lines.push(`Here's where things stand for ${args.tenantName} on ${args.localDate}:`);
  lines.push('');
  lines.push(
    `• ${metrics.pendingActions} pending item${metrics.pendingActions === 1 ? '' : 's'} in your review queue`,
  );
  lines.push(
    `• ${metrics.newMessagesSinceYesterday} new customer message${metrics.newMessagesSinceYesterday === 1 ? '' : 's'} since yesterday`,
  );
  lines.push(
    `• ${metrics.activeCustomersLast7Days} customer${metrics.activeCustomersLast7Days === 1 ? '' : 's'} active in the last week`,
  );
  if (metrics.activePolicies.length > 0) {
    lines.push(`• Active policies: ${metrics.activePolicies.join(', ')}`);
  }
  if (metrics.pendingActions === 0) {
    lines.push('');
    lines.push('Nothing waiting on you. Have a good one.');
  }
  return lines.join('\n');
}

async function countNewMessagesSince(tenantId: TenantId, since: Date): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ c: string }>(
      `SELECT count(*)::text AS c
         FROM messages
        WHERE direction = 'inbound'
          AND COALESCE(received_at, created_at) >= $1`,
      [since],
    );
    return Number.parseInt(result.rows[0]?.c ?? '0', 10);
  });
}

async function countActiveCustomersSince(tenantId: TenantId, since: Date): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ c: string }>(
      `SELECT count(DISTINCT customer_id)::text AS c
         FROM messages
        WHERE COALESCE(received_at, created_at) >= $1`,
      [since],
    );
    return Number.parseInt(result.rows[0]?.c ?? '0', 10);
  });
}

function isPolicyEnabled(value: Readonly<Record<string, unknown>>): boolean {
  // Most policies in the v0 schema follow {enabled: true|false}; for
  // policy keys with different shapes (e.g., business_hours) we treat
  // their presence as "active" — listing them tells the operator the
  // policy exists, even if the granular meaning isn't decoded here.
  if ('enabled' in value) return value.enabled === true;
  return Object.keys(value).length > 0;
}
