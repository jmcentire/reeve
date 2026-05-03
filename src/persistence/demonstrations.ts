// Demonstration retrieval for few-shot in-context learning. Returns
// the most-recent N operator-approved-or-edited actions for a given
// (tenant, action_class), shaped as `(input, finalOutput)` pairs that
// the receptionist (and other agent roles) can inline as in-context
// examples on the next draft.
//
// Motivation: AdaptAgent (Verma et al., 2024) shows 1-2 in-context
// demonstrations boost web-agent success rate 3-7% absolute on
// unseen settings. Reeve's analogous case is "agent drafting for an
// operator it has fewer past examples for"; surfacing 2 prior
// approved/edited drafts gives the agent the operator's voice
// without changing the prompt skeleton.
//
// Tenant-scoped: queries run inside `withTenant` so RLS prevents any
// cross-tenant leakage. v0.5.5 never shares demonstrations across
// tenants; that decision lives in the v2-deferred cross-tenant
// signal flow.

import type { CustomerId, TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface Demonstration {
  // The action's payload as the agent originally proposed it.
  readonly draftInput: Readonly<Record<string, unknown>>;
  // The operator's final output. For 'edited' dispositions this is
  // payload_final; for 'approved' it's the original payload (operator
  // accepted the draft as-is).
  readonly finalOutput: Readonly<Record<string, unknown>>;
  // 'approved' or 'edited'. 'rejected' actions are not surfaced as
  // positive demonstrations because they teach the wrong direction.
  readonly disposition: 'approved' | 'edited';
  readonly decidedAt: Date;
}

interface GetDemonstrationsArgs {
  readonly tenantId: TenantId;
  readonly actionType: string;
  // Maximum demonstrations to return. Default 2 — gains saturate
  // around 5 per the AdaptAgent paper, prompt cost grows linearly.
  readonly limit?: number;
  // When set, biases toward demonstrations from the same customer
  // first (operator's voice for that customer specifically), then
  // falls back to other customers in the tenant. Improves draft
  // fidelity for repeat customers.
  readonly customerId?: CustomerId;
}

const DEFAULT_LIMIT = 2;

export async function getRelevantDemonstrations(
  args: GetDemonstrationsArgs,
): Promise<readonly Demonstration[]> {
  const limit = args.limit ?? DEFAULT_LIMIT;
  if (limit <= 0) return [];

  return withTenant(args.tenantId, async (client) => {
    // Two-phase query: prefer same-customer demonstrations when
    // customerId is provided, then top up from any-customer in the
    // same action class until we have `limit` results.
    const collected: Demonstration[] = [];

    if (args.customerId) {
      const sameCustomer = await client.query<DemonstrationRow>(
        `SELECT payload, payload_final, disposition, decided_at
           FROM actions
          WHERE action_type = $1
            AND customer_id = $2
            AND disposition IN ('approved', 'edited')
            AND decided_at IS NOT NULL
          ORDER BY decided_at DESC
          LIMIT $3`,
        [args.actionType, args.customerId, limit],
      );
      collected.push(...sameCustomer.rows.map(rowToDemonstration));
    }

    if (collected.length < limit) {
      const remaining = limit - collected.length;
      const anyCustomer = await client.query<DemonstrationRow>(
        `SELECT payload, payload_final, disposition, decided_at
           FROM actions
          WHERE action_type = $1
            AND disposition IN ('approved', 'edited')
            AND decided_at IS NOT NULL
            ${args.customerId ? 'AND (customer_id IS NULL OR customer_id != $2)' : ''}
          ORDER BY decided_at DESC
          LIMIT ${args.customerId ? '$3' : '$2'}`,
        args.customerId ? [args.actionType, args.customerId, remaining] : [args.actionType, remaining],
      );
      collected.push(...anyCustomer.rows.map(rowToDemonstration));
    }

    return collected;
  });
}

interface DemonstrationRow {
  readonly payload: Record<string, unknown>;
  readonly payload_final: Record<string, unknown> | null;
  readonly disposition: string;
  readonly decided_at: Date;
}

function rowToDemonstration(row: DemonstrationRow): Demonstration {
  const isEdited = row.disposition === 'edited';
  return {
    draftInput: row.payload,
    // For edited actions, payload_final is the operator's version.
    // For approved actions, payload was correct as-is.
    finalOutput: isEdited && row.payload_final ? row.payload_final : row.payload,
    disposition: isEdited ? 'edited' : 'approved',
    decidedAt: row.decided_at,
  };
}
