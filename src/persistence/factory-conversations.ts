// Software-factory refinement-conversation persistence (PRD-refinement +
// architecture-agreement loop; see src/agents/factory-analyst.ts).
//
// Same shape as factory-submissions.ts: every query runs inside withTenant so
// RLS isolates tenants, and every write emits its audit event on the SAME
// client via emitEventIn so the row and its audit row commit (or roll back)
// together in one transaction (the SEQ10 lesson — never a separate appendEvent
// transaction that could diverge from the mutation on a crash between them).
//
// The thread is APPEND-ONLY: there is deliberately no UPDATE/DELETE path. The
// seq column is 1-based and computed from the current turn count inside the
// same transaction; the UNIQUE(tenant, submission, seq) constraint is the
// concurrency guard (two simultaneous appends collide and one loses).
//
// Module boundary: persistence/ imports only domain/ + pg (+ events /
// tenant-context here). The shared conversation value-types come from
// domain/factory/types.ts, NOT src/factory/ (which persistence may not import).

import type {
  FactoryConversationRole,
  FactoryConversationTurnKind,
} from '../domain/factory/types.js';
import type { TenantId } from '../domain/types.js';
import { emitEventIn } from './events.js';
import type { FactorySubmissionId } from './factory-submissions.js';
import { withTenant } from './tenant-context.js';

export interface FactoryConversationTurnRecord {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly seq: number;
  readonly role: FactoryConversationRole;
  readonly turnKind: FactoryConversationTurnKind;
  readonly content: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
}

interface FactoryConversationTurnRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly submission_id: string;
  readonly seq: number;
  readonly role: string;
  readonly turn_kind: string;
  readonly content: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly created_at: Date;
}

const TURN_COLUMNS = `id, tenant_id, submission_id, seq, role, turn_kind,
  content, payload, created_at`;

function rowToTurn(r: FactoryConversationTurnRow): FactoryConversationTurnRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id as TenantId,
    submissionId: r.submission_id as FactorySubmissionId,
    seq: r.seq,
    role: r.role as FactoryConversationRole,
    turnKind: r.turn_kind as FactoryConversationTurnKind,
    content: r.content,
    payload: r.payload ?? {},
    createdAt: r.created_at,
  };
}

export interface AppendConversationTurnArgs {
  readonly submissionId: FactorySubmissionId;
  readonly role: FactoryConversationRole;
  readonly turnKind: FactoryConversationTurnKind;
  readonly content?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

// Append one turn to a submission's thread. seq is derived from the current
// turn count IN THE SAME TRANSACTION, so the ordering is stable and the UNIQUE
// constraint fails closed on a concurrent double-append. Emits
// factory_conversation_turn_appended on the same client (atomic audit, SEQ10).
export async function appendConversationTurn(
  tenantId: TenantId,
  args: AppendConversationTurnArgs,
  actor: string,
): Promise<FactoryConversationTurnRecord> {
  return withTenant(tenantId, async (client) => {
    const countResult = await client.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM factory_submission_conversations WHERE submission_id = $1',
      [args.submissionId],
    );
    const seq = Number(countResult.rows[0]?.c ?? '0') + 1;
    const result = await client.query<FactoryConversationTurnRow>(
      `INSERT INTO factory_submission_conversations
          (tenant_id, submission_id, seq, role, turn_kind, content, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING ${TURN_COLUMNS}`,
      [
        tenantId,
        args.submissionId,
        seq,
        args.role,
        args.turnKind,
        args.content ?? '',
        JSON.stringify(args.payload ?? {}),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('appendConversationTurn: insert returned no row');
    const turn = rowToTurn(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_conversation_turn_appended',
      actor,
      payload: {
        submissionId: turn.submissionId,
        seq: turn.seq,
        role: turn.role,
        turnKind: turn.turnKind,
      },
    });
    return turn;
  });
}

export async function listConversationTurns(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<readonly FactoryConversationTurnRecord[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactoryConversationTurnRow>(
      `SELECT ${TURN_COLUMNS} FROM factory_submission_conversations
        WHERE submission_id = $1
        ORDER BY seq ASC`,
      [submissionId],
    );
    return result.rows.map(rowToTurn);
  });
}

// The most recent turn of a given kind (the current PRD summary or the current
// architecture proposal), or null when none has been recorded. Used by the
// orchestration to read the latest structured proposal to lock.
export async function getLatestTurnByKind(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
  turnKind: FactoryConversationTurnKind,
): Promise<FactoryConversationTurnRecord | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactoryConversationTurnRow>(
      `SELECT ${TURN_COLUMNS} FROM factory_submission_conversations
        WHERE submission_id = $1 AND turn_kind = $2
        ORDER BY seq DESC
        LIMIT 1`,
      [submissionId, turnKind],
    );
    const row = result.rows[0];
    return row ? rowToTurn(row) : null;
  });
}
