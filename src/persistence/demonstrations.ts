// Demonstration retrieval for few-shot in-context learning. Returns
// the most-relevant N operator-approved-or-edited actions for a given
// (tenant, action_class), shaped as `(input, finalOutput)` pairs that
// the receptionist (and other agent roles) can inline as in-context
// examples on the next draft.
//
// Two ranking modes:
//   - **Recency** (default when no currentInputText): newest first,
//     same-customer preferred. Cheap, sufficient for cold-start.
//   - **Similarity** (when currentInputText is provided): pull a
//     candidate pool by recency, score each by Jaccard token overlap
//     against the inbound, return the top N. Selects the prior
//     drafts most analogous to the message at hand. The token-
//     overlap score is intentionally simple — embedding-based
//     retrieval is a v1+ lever once apprentice has a per-tenant
//     embedding model running.
//
// AdaptAgent (Verma et al., 2024) shows demo selection beats demo
// volume: 1-2 well-chosen demos boost task success more than 5
// random ones. Customer-similarity selection is reeve's small first
// step in that direction.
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
  // Set in similarity mode: 0–1 Jaccard score versus the inbound.
  // Undefined in recency mode.
  readonly similarityScore?: number;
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
  // When provided, rank candidates by Jaccard similarity to this
  // inbound text. Without it, behavior is recency-only.
  readonly currentInputText?: string;
  // Candidate pool size for similarity ranking. The query pulls
  // this many recent demos, then scores them. Larger = better
  // selection but more DB read; 20 is the v0.5.5 default.
  readonly candidatePoolSize?: number;
}

const DEFAULT_LIMIT = 2;
const DEFAULT_CANDIDATE_POOL = 20;

// Common English stopwords — dropped from token sets before scoring
// so the similarity signal isn't dominated by 'the' / 'a' / 'is'.
// Curated for SMS/email shape (small bag); not exhaustive.
const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'but',
  'by',
  'do',
  'for',
  'from',
  'had',
  'has',
  'have',
  'he',
  'her',
  'here',
  'hi',
  'his',
  'hello',
  'how',
  'i',
  'if',
  'in',
  'is',
  'it',
  'its',
  'just',
  'me',
  'my',
  'no',
  'not',
  'of',
  'on',
  'or',
  'our',
  'so',
  'some',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'they',
  'this',
  'to',
  'up',
  'us',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
  'thanks',
  'thank',
]);

export async function getRelevantDemonstrations(
  args: GetDemonstrationsArgs,
): Promise<readonly Demonstration[]> {
  const limit = args.limit ?? DEFAULT_LIMIT;
  if (limit <= 0) return [];

  // Without currentInputText, run the original recency-only path —
  // cheaper and matches v0.5 behavior for callers that don't yet
  // pass the inbound text through.
  if (!args.currentInputText) {
    return loadByRecency(args, limit);
  }

  // Similarity mode: pull a larger pool, then score + slice.
  const poolSize = args.candidatePoolSize ?? DEFAULT_CANDIDATE_POOL;
  const candidates = await loadByRecency(args, poolSize);
  if (candidates.length === 0) return [];

  const inputTokens = tokenize(args.currentInputText);
  if (inputTokens.size === 0) {
    // Empty token set after stopword removal — fall back to recency.
    return candidates.slice(0, limit);
  }

  const scored = candidates.map((d) => {
    const candidateTokens = tokenize(extractDemoText(d));
    return {
      ...d,
      similarityScore: jaccardSimilarity(inputTokens, candidateTokens),
    };
  });
  // Stable sort: similarity DESC, then decidedAt DESC for ties so
  // recency breaks ties in favor of fresher operator voice.
  scored.sort((a, b) => {
    const ds = (b.similarityScore ?? 0) - (a.similarityScore ?? 0);
    if (ds !== 0) return ds;
    return b.decidedAt.getTime() - a.decidedAt.getTime();
  });
  return scored.slice(0, limit);
}

async function loadByRecency(
  args: GetDemonstrationsArgs,
  limit: number,
): Promise<readonly Demonstration[]> {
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
            -- Exclude anonymized rows. A right-to-erasure delete
            -- (deleteCustomerData) sets actions.customer_id = NULL while
            -- deliberately leaving payload/payload_final intact for the
            -- tax/audit chain. A NULL customer_id is therefore the erasure
            -- signature: without this guard an erased customer's message
            -- body resurfaces tenant-wide as a few-shot demonstration,
            -- leaking PII the operator was legally required to delete.
            AND customer_id IS NOT NULL
            ${args.customerId ? 'AND customer_id != $2' : ''}
          ORDER BY decided_at DESC
          LIMIT ${args.customerId ? '$3' : '$2'}`,
        args.customerId
          ? [args.actionType, args.customerId, remaining]
          : [args.actionType, remaining],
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

// ---- Similarity helpers ----

// Tokenize: lowercase, split on non-word boundaries, drop stopwords
// + tokens shorter than 2 chars (single letters are noise). Return
// a Set so Jaccard is O(|smaller|) without dedup.
export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z0-9]{2,}/g);
  if (!matches) return tokens;
  for (const t of matches) {
    if (!STOPWORDS.has(t)) tokens.add(t);
  }
  return tokens;
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersect = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of smaller) {
    if (larger.has(tok)) intersect += 1;
  }
  const union = a.size + b.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

// Pull the human-meaningful body out of a demonstration's payload
// for similarity scoring. The receptionist's actions store either
// (subject, body) for email or (body) for sms — we score against
// the body text either way; the subject is short and noisy.
function extractDemoText(d: Demonstration): string {
  const draft = d.draftInput;
  const draftBody = typeof draft.body === 'string' ? draft.body : '';
  // Also include the final's body in case the operator's edits
  // shifted phrasing significantly — similarity to the operator's
  // VERSION is what we want, not just the agent's draft.
  const final = d.finalOutput;
  const finalBody = typeof final.body === 'string' ? final.body : '';
  return `${draftBody} ${finalBody}`.trim();
}
