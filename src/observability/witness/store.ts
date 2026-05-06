// Pg-backed DecisionStore for @stack/witness. Wires Reeve's auth pool
// into the witness library so all decisions persist in
// witness_decisions across the cluster.
//
// Witness decisions are NOT tenant-scoped via RLS — a Reeve operator
// might answer decisions across multiple tenants in a single session,
// and the authorized_roles + operator session is the authority
// mechanism, not tenant_id. The store uses the auth pool, not
// withTenant.

import type {
  Decision,
  DecisionId,
  DecisionQuery,
  DecisionStatus,
  DecisionStore,
  DecisionUpdate,
  SurfaceName,
} from '@stack/witness';
import { getAuthPool } from '../../persistence/auth-pool.js';

type WitnessDecisionRow = {
  id: string;
  kind: string;
  input: unknown;
  response_shape: unknown;
  authorized_roles: string[];
  surfaces: string[];
  context_hash: string | null;
  requires_two_person: boolean;
  timeout_at: Date;
  ack_at: Date | null;
  ack_surface: string | null;
  ack_operator: string | null;
  fallback_fired_at: Date | null;
  first_operator: string | null;
  first_at: Date | null;
  first_rationale: string | null;
  first_answer: unknown;
  second_operator: string | null;
  second_at: Date | null;
  second_rationale: string | null;
  second_answer: unknown;
  status: DecisionStatus;
  closed_reason: string | null;
  created_at: Date;
  closed_at: Date | null;
};

function rowToDecision(row: WitnessDecisionRow): Decision {
  return {
    id: row.id,
    kind: row.kind,
    input: row.input,
    responseShape: row.response_shape as Record<string, unknown>,
    authorizedRoles: row.authorized_roles,
    surfaces: row.surfaces as readonly SurfaceName[],
    requiresTwoPerson: row.requires_two_person,
    contextHash: row.context_hash,
    timeoutAt: row.timeout_at.getTime(),
    firstOperator: row.first_operator,
    firstAt: row.first_at ? row.first_at.getTime() : null,
    firstRationale: row.first_rationale,
    firstAnswer: row.first_answer,
    secondOperator: row.second_operator,
    secondAt: row.second_at ? row.second_at.getTime() : null,
    secondRationale: row.second_rationale,
    secondAnswer: row.second_answer,
    status: row.status,
    closedReason: row.closed_reason,
    createdAt: row.created_at.getTime(),
    closedAt: row.closed_at ? row.closed_at.getTime() : null,
  };
}

const SELECT_DECISION = `
  id, kind, input, response_shape, authorized_roles, surfaces,
  context_hash, requires_two_person, timeout_at, ack_at, ack_surface,
  ack_operator, fallback_fired_at, first_operator, first_at,
  first_rationale, first_answer, second_operator, second_at,
  second_rationale, second_answer, status, closed_reason, created_at,
  closed_at
`;

export const reevePgWitnessStore: DecisionStore = {
  async insert(decision) {
    const pool = getAuthPool();
    await pool.query(
      `INSERT INTO witness_decisions
         (id, kind, input, response_shape, authorized_roles, surfaces,
          context_hash, requires_two_person, timeout_at,
          first_operator, first_at, first_rationale, first_answer,
          second_operator, second_at, second_rationale, second_answer,
          status, closed_reason, created_at, closed_at)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6,
               $7, $8, to_timestamp($9::bigint / 1000.0),
               $10, $11::timestamptz, $12, $13::jsonb,
               $14, $15::timestamptz, $16, $17::jsonb,
               $18, $19, to_timestamp($20::bigint / 1000.0),
               $21::timestamptz)`,
      [
        decision.id,
        decision.kind,
        JSON.stringify(decision.input),
        JSON.stringify(decision.responseShape),
        decision.authorizedRoles,
        decision.surfaces,
        decision.contextHash,
        decision.requiresTwoPerson,
        decision.timeoutAt,
        decision.firstOperator,
        decision.firstAt ? new Date(decision.firstAt).toISOString() : null,
        decision.firstRationale,
        decision.firstAnswer === null ? null : JSON.stringify(decision.firstAnswer),
        decision.secondOperator,
        decision.secondAt ? new Date(decision.secondAt).toISOString() : null,
        decision.secondRationale,
        decision.secondAnswer === null ? null : JSON.stringify(decision.secondAnswer),
        decision.status,
        decision.closedReason,
        decision.createdAt,
        decision.closedAt ? new Date(decision.closedAt).toISOString() : null,
      ],
    );
  },

  async get(id: DecisionId) {
    const pool = getAuthPool();
    const r = await pool.query<WitnessDecisionRow>(
      `SELECT ${SELECT_DECISION} FROM witness_decisions WHERE id = $1`,
      [id],
    );
    const row = r.rows[0];
    return row ? rowToDecision(row) : null;
  },

  async update(id, patch: DecisionUpdate) {
    const pool = getAuthPool();
    const sets: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    function push(field: string, value: unknown, cast = ''): void {
      sets.push(`${field} = $${idx}${cast}`);
      values.push(value);
      idx += 1;
    }

    if (patch.firstOperator !== undefined) push('first_operator', patch.firstOperator);
    if (patch.firstAt !== undefined) {
      push('first_at', patch.firstAt === null ? null : new Date(patch.firstAt).toISOString());
    }
    if (patch.firstRationale !== undefined) push('first_rationale', patch.firstRationale);
    if (patch.firstAnswer !== undefined) {
      push(
        'first_answer',
        patch.firstAnswer === null ? null : JSON.stringify(patch.firstAnswer),
        '::jsonb',
      );
    }
    if (patch.secondOperator !== undefined) push('second_operator', patch.secondOperator);
    if (patch.secondAt !== undefined) {
      push('second_at', patch.secondAt === null ? null : new Date(patch.secondAt).toISOString());
    }
    if (patch.secondRationale !== undefined) push('second_rationale', patch.secondRationale);
    if (patch.secondAnswer !== undefined) {
      push(
        'second_answer',
        patch.secondAnswer === null ? null : JSON.stringify(patch.secondAnswer),
        '::jsonb',
      );
    }
    if (patch.status !== undefined) push('status', patch.status);
    if (patch.closedReason !== undefined) push('closed_reason', patch.closedReason);
    if (patch.closedAt !== undefined) {
      push('closed_at', patch.closedAt === null ? null : new Date(patch.closedAt).toISOString());
    }
    if (patch.ackAt !== undefined) {
      push('ack_at', patch.ackAt === null ? null : new Date(patch.ackAt).toISOString());
    }
    if (patch.ackSurface !== undefined) push('ack_surface', patch.ackSurface);
    if (patch.ackOperator !== undefined) push('ack_operator', patch.ackOperator);
    if (patch.fallbackFiredAt !== undefined) {
      push(
        'fallback_fired_at',
        patch.fallbackFiredAt === null ? null : new Date(patch.fallbackFiredAt).toISOString(),
      );
    }

    if (sets.length === 0) {
      // Nothing to patch; return current row (mimics canonical no-op).
      return this.get(id);
    }

    const idParam = `$${idx}`;
    values.push(id);
    let where = `WHERE id = ${idParam}`;
    if (patch.expectedStatus !== undefined) {
      idx += 1;
      values.push(patch.expectedStatus);
      where += ` AND status = $${idx}`;
    }

    const sql = `
      UPDATE witness_decisions
         SET ${sets.join(', ')}
       ${where}
      RETURNING ${SELECT_DECISION}
    `;
    const r = await pool.query<WitnessDecisionRow>(sql, values);
    const row = r.rows[0];
    return row ? rowToDecision(row) : null;
  },

  async query(filter: DecisionQuery) {
    const pool = getAuthPool();
    const wheres: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      values.push(statuses);
      wheres.push(`status = ANY($${idx}::text[])`);
      idx += 1;
    }
    if (filter.kind !== undefined) {
      const kinds = Array.isArray(filter.kind) ? filter.kind : [filter.kind];
      values.push(kinds);
      wheres.push(`kind = ANY($${idx}::text[])`);
      idx += 1;
    }
    if (filter.createdBefore !== undefined) {
      values.push(new Date(filter.createdBefore).toISOString());
      wheres.push(`created_at < $${idx}::timestamptz`);
      idx += 1;
    }

    const where = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : '';
    const limit = filter.limit ?? 50;
    values.push(limit);
    const sql = `
      SELECT ${SELECT_DECISION}
        FROM witness_decisions
       ${where}
       ORDER BY created_at DESC
       LIMIT $${idx}
    `;
    const r = await pool.query<WitnessDecisionRow>(sql, values);
    let rows = r.rows.map(rowToDecision);
    // authorizedFor is post-filtered (see canonical contract).
    if (filter.authorizedFor && filter.authorizedFor.length > 0) {
      const wanted = new Set(filter.authorizedFor);
      rows = rows.filter((d) => d.authorizedRoles.some((r) => wanted.has(r)));
    }
    return rows;
  },
};
