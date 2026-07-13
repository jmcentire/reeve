// Software-factory submission persistence (plan 06, Phase 1).
//
// Same shape as tickets.ts: every query runs inside withTenant so RLS
// isolates tenants, and every state mutation emits its audit event on the
// SAME client via emitEventIn so the row change and its audit row commit (or
// roll back) together in one transaction. This is the SEQ10 lesson made
// explicit — never a separate appendEvent transaction that could diverge from
// the mutation on a crash between them.
//
// Module boundary: persistence/ imports only domain/ + pg (+ events /
// tenant-context here). The shared factory value-types come from
// domain/factory/types.ts, NOT src/factory/ (which persistence may not import
// — see .dependency-cruiser.cjs `lower-layers-no-factory`).

import type { PoolClient } from 'pg';
import type {
  FactoryGap,
  FactoryInfoQuestion,
  FactoryReviewVerdict,
  FactorySubmissionKind,
  FactorySubmissionStatus,
} from '../domain/factory/types.js';
import type { TenantId } from '../domain/types.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';

export type FactorySubmissionId = string & { readonly __brand: 'FactorySubmissionId' };
export const factorySubmissionId = (s: string): FactorySubmissionId => s as FactorySubmissionId;

export interface FactorySubmissionRecord {
  readonly id: FactorySubmissionId;
  readonly tenantId: TenantId;
  readonly kind: FactorySubmissionKind;
  readonly title: string | null;
  readonly status: FactorySubmissionStatus;
  readonly submittedBy: string | null;
  readonly problemStatement: string | null;
  readonly acceptanceCriteria: string | null;
  readonly affectedSurface: string | null;
  readonly concreteExample: string | null;
  readonly additiveScope: string | null;
  readonly techSpec: string | null;
  // Per-submission auto-merge toggle (plan 06 Phase 4.3). Default OFF: an ALLOW
  // merge decision still requires an explicit promote action unless this is on.
  readonly autoMerge: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface FactorySubmissionRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly kind: string;
  readonly title: string | null;
  readonly status: string;
  readonly submitted_by: string | null;
  readonly problem_statement: string | null;
  readonly acceptance_criteria: string | null;
  readonly affected_surface: string | null;
  readonly concrete_example: string | null;
  readonly additive_scope: string | null;
  readonly tech_spec: string | null;
  readonly auto_merge: boolean;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const SUBMISSION_COLUMNS = `id, tenant_id, kind, title, status, submitted_by,
  problem_statement, acceptance_criteria, affected_surface, concrete_example,
  additive_scope, tech_spec, auto_merge, created_at, updated_at`;

function rowToSubmission(r: FactorySubmissionRow): FactorySubmissionRecord {
  return {
    id: factorySubmissionId(r.id),
    tenantId: r.tenant_id as TenantId,
    kind: r.kind as FactorySubmissionKind,
    title: r.title,
    status: r.status as FactorySubmissionStatus,
    submittedBy: r.submitted_by,
    problemStatement: r.problem_statement,
    acceptanceCriteria: r.acceptance_criteria,
    affectedSurface: r.affected_surface,
    concreteExample: r.concrete_example,
    additiveScope: r.additive_scope,
    techSpec: r.tech_spec,
    autoMerge: r.auto_merge,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface FactoryReviewRecord {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly round: number;
  readonly verdict: FactoryReviewVerdict;
  readonly gaps: readonly FactoryGap[];
  readonly createdAt: Date;
}

interface FactoryReviewRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly submission_id: string;
  readonly round: number;
  readonly verdict: string;
  readonly gaps: readonly FactoryGap[];
  readonly created_at: Date;
}

function rowToReview(r: FactoryReviewRow): FactoryReviewRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id as TenantId,
    submissionId: factorySubmissionId(r.submission_id),
    round: r.round,
    verdict: r.verdict as FactoryReviewVerdict,
    gaps: r.gaps,
    createdAt: r.created_at,
  };
}

export interface FactoryInfoRequestRecord {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly round: number;
  readonly questions: readonly FactoryInfoQuestion[];
  readonly answeredAt: Date | null;
  readonly createdAt: Date;
}

interface FactoryInfoRequestRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly submission_id: string;
  readonly round: number;
  readonly questions: readonly FactoryInfoQuestion[];
  readonly answered_at: Date | null;
  readonly created_at: Date;
}

function rowToInfoRequest(r: FactoryInfoRequestRow): FactoryInfoRequestRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id as TenantId,
    submissionId: factorySubmissionId(r.submission_id),
    round: r.round,
    questions: r.questions,
    answeredAt: r.answered_at,
    createdAt: r.created_at,
  };
}

// ---------------------------------------------------------------------------
// Create + read.
// ---------------------------------------------------------------------------

export interface CreateSubmissionArgs {
  readonly kind: FactorySubmissionKind;
  readonly title?: string | null;
  readonly submittedBy?: string | null;
  readonly problemStatement?: string | null;
  readonly acceptanceCriteria?: string | null;
  readonly affectedSurface?: string | null;
  readonly concreteExample?: string | null;
  readonly additiveScope?: string | null;
  readonly techSpec?: string | null;
}

export async function createSubmission(
  tenantId: TenantId,
  args: CreateSubmissionArgs,
): Promise<FactorySubmissionRecord> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactorySubmissionRow>(
      `INSERT INTO factory_submissions (
          tenant_id, kind, title, submitted_by,
          problem_statement, acceptance_criteria, affected_surface,
          concrete_example, additive_scope, tech_spec
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${SUBMISSION_COLUMNS}`,
      [
        tenantId,
        args.kind,
        args.title ?? null,
        args.submittedBy ?? null,
        args.problemStatement ?? null,
        args.acceptanceCriteria ?? null,
        args.affectedSurface ?? null,
        args.concreteExample ?? null,
        args.additiveScope ?? null,
        args.techSpec ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('createSubmission: insert returned no row');
    const submission = rowToSubmission(row);
    // Atomic audit: same client/transaction as the INSERT (SEQ10).
    await emitEventIn(client, tenantId, {
      eventType: 'factory_submission_created',
      actor: args.submittedBy ?? 'system',
      payload: { submissionId: submission.id, kind: submission.kind, status: submission.status },
    });
    return submission;
  });
}

export async function getSubmission(
  tenantId: TenantId,
  id: FactorySubmissionId,
): Promise<FactorySubmissionRecord | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactorySubmissionRow>(
      `SELECT ${SUBMISSION_COLUMNS} FROM factory_submissions WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToSubmission(row) : null;
  });
}

export interface ListSubmissionsOptions {
  readonly status?: FactorySubmissionStatus | readonly FactorySubmissionStatus[];
  readonly limit?: number;
}

export async function listSubmissions(
  tenantId: TenantId,
  options: ListSubmissionsOptions = {},
): Promise<readonly FactorySubmissionRecord[]> {
  return withTenant(tenantId, async (client) => {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (options.status) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      params.push(statuses);
      conditions.push(`status = ANY($${params.length}::text[])`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(options.limit ?? 100);
    const result = await client.query<FactorySubmissionRow>(
      `SELECT ${SUBMISSION_COLUMNS} FROM factory_submissions
        ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length}`,
      params,
    );
    return result.rows.map(rowToSubmission);
  });
}

// ---------------------------------------------------------------------------
// Field edits (the no-JS wizard advances one field per step).
// ---------------------------------------------------------------------------

export interface SubmissionFieldPatch {
  readonly title?: string;
  readonly problemStatement?: string;
  readonly acceptanceCriteria?: string;
  readonly affectedSurface?: string;
  readonly concreteExample?: string;
  readonly additiveScope?: string;
  readonly techSpec?: string;
}

// Update only the provided fields (COALESCE keeps existing values for the
// undefined ones — the wizard only fills fields forward, never clears them to
// null). Emits factory_submission_revised naming the changed fields, atomic.
export async function updateSubmissionFields(
  tenantId: TenantId,
  id: FactorySubmissionId,
  patch: SubmissionFieldPatch,
  actor: string,
): Promise<FactorySubmissionRecord> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactorySubmissionRow>(
      `UPDATE factory_submissions SET
          title = COALESCE($2, title),
          problem_statement = COALESCE($3, problem_statement),
          acceptance_criteria = COALESCE($4, acceptance_criteria),
          affected_surface = COALESCE($5, affected_surface),
          concrete_example = COALESCE($6, concrete_example),
          additive_scope = COALESCE($7, additive_scope),
          tech_spec = COALESCE($8, tech_spec),
          updated_at = now()
        WHERE id = $1
        RETURNING ${SUBMISSION_COLUMNS}`,
      [
        id,
        patch.title ?? null,
        patch.problemStatement ?? null,
        patch.acceptanceCriteria ?? null,
        patch.affectedSurface ?? null,
        patch.concreteExample ?? null,
        patch.additiveScope ?? null,
        patch.techSpec ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`updateSubmissionFields: submission ${id} not found in tenant ${tenantId}`);
    }
    const submission = rowToSubmission(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_submission_revised',
      actor,
      payload: {
        submissionId: submission.id,
        fields: Object.keys(patch).filter(
          (k) => patch[k as keyof SubmissionFieldPatch] !== undefined,
        ),
      },
    });
    return submission;
  });
}

// ---------------------------------------------------------------------------
// Status transitions.
// ---------------------------------------------------------------------------

export async function transitionStatus(
  tenantId: TenantId,
  id: FactorySubmissionId,
  status: FactorySubmissionStatus,
  actor: string,
): Promise<FactorySubmissionRecord> {
  return withTenant(tenantId, async (client) => {
    // Lock + read the prior status so the audit records the true transition.
    const prior = await client.query<{ status: string }>(
      'SELECT status FROM factory_submissions WHERE id = $1 FOR UPDATE',
      [id],
    );
    const priorRow = prior.rows[0];
    if (!priorRow) {
      throw new Error(`transitionStatus: submission ${id} not found in tenant ${tenantId}`);
    }
    const result = await client.query<FactorySubmissionRow>(
      `UPDATE factory_submissions SET status = $1, updated_at = now()
        WHERE id = $2
        RETURNING ${SUBMISSION_COLUMNS}`,
      [status, id],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`transitionStatus: submission ${id} vanished mid-transaction`);
    }
    const submission = rowToSubmission(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_submission_transitioned',
      actor,
      payload: {
        submissionId: submission.id,
        fromStatus: priorRow.status,
        toStatus: submission.status,
      },
    });
    return submission;
  });
}

// Set the per-submission auto-merge toggle, recording the change atomically in
// the append-only log. Locks the row FOR UPDATE so the audit reflects the true
// prior value even under concurrent writes.
export async function setAutoMerge(
  tenantId: TenantId,
  id: FactorySubmissionId,
  autoMerge: boolean,
  actor: string,
): Promise<FactorySubmissionRecord> {
  return withTenant(tenantId, async (client) => {
    const prior = await client.query<{ auto_merge: boolean }>(
      'SELECT auto_merge FROM factory_submissions WHERE id = $1 FOR UPDATE',
      [id],
    );
    const priorRow = prior.rows[0];
    if (!priorRow) {
      throw new Error(`setAutoMerge: submission ${id} not found in tenant ${tenantId}`);
    }
    const result = await client.query<FactorySubmissionRow>(
      `UPDATE factory_submissions SET auto_merge = $1, updated_at = now()
        WHERE id = $2
        RETURNING ${SUBMISSION_COLUMNS}`,
      [autoMerge, id],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`setAutoMerge: submission ${id} vanished mid-transaction`);
    const submission = rowToSubmission(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_auto_merge_set',
      actor,
      payload: {
        submissionId: submission.id,
        fromAutoMerge: priorRow.auto_merge,
        toAutoMerge: submission.autoMerge,
      },
    });
    return submission;
  });
}

// ---------------------------------------------------------------------------
// Review rounds + info requests.
// ---------------------------------------------------------------------------

export interface RecordReviewArgs {
  readonly submissionId: FactorySubmissionId;
  readonly round: number;
  readonly verdict: FactoryReviewVerdict;
  readonly gaps: readonly FactoryGap[];
}

export async function recordReview(
  tenantId: TenantId,
  args: RecordReviewArgs,
  actor: string,
): Promise<FactoryReviewRecord> {
  return withTenant(tenantId, async (client) => {
    const review = await recordReviewIn(client, tenantId, args);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_review_recorded',
      actor,
      payload: {
        submissionId: args.submissionId,
        round: args.round,
        verdict: args.verdict,
        gapCount: args.gaps.length,
      },
    });
    return review;
  });
}

async function recordReviewIn(
  client: PoolClient,
  tenantId: TenantId,
  args: RecordReviewArgs,
): Promise<FactoryReviewRecord> {
  const result = await client.query<FactoryReviewRow>(
    `INSERT INTO factory_reviews (tenant_id, submission_id, round, verdict, gaps)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING id, tenant_id, submission_id, round, verdict, gaps, created_at`,
    [tenantId, args.submissionId, args.round, args.verdict, JSON.stringify(args.gaps)],
  );
  const row = result.rows[0];
  if (!row) throw new Error('recordReview: insert returned no row');
  return rowToReview(row);
}

export interface RecordInfoRequestArgs {
  readonly submissionId: FactorySubmissionId;
  readonly round: number;
  readonly questions: readonly FactoryInfoQuestion[];
}

export async function recordInfoRequest(
  tenantId: TenantId,
  args: RecordInfoRequestArgs,
  actor: string,
): Promise<FactoryInfoRequestRecord> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactoryInfoRequestRow>(
      `INSERT INTO factory_info_requests (tenant_id, submission_id, round, questions)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING id, tenant_id, submission_id, round, questions, answered_at, created_at`,
      [tenantId, args.submissionId, args.round, JSON.stringify(args.questions)],
    );
    const row = result.rows[0];
    if (!row) throw new Error('recordInfoRequest: insert returned no row');
    const infoRequest = rowToInfoRequest(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_info_requested',
      actor,
      payload: {
        submissionId: args.submissionId,
        round: args.round,
        questionCount: args.questions.length,
      },
    });
    return infoRequest;
  });
}

export async function countReviews(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM factory_reviews WHERE submission_id = $1',
      [submissionId],
    );
    return Number(result.rows[0]?.c ?? '0');
  });
}

export async function listReviews(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<readonly FactoryReviewRecord[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactoryReviewRow>(
      `SELECT id, tenant_id, submission_id, round, verdict, gaps, created_at
         FROM factory_reviews
        WHERE submission_id = $1
        ORDER BY round ASC`,
      [submissionId],
    );
    return result.rows.map(rowToReview);
  });
}

export async function listInfoRequests(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<readonly FactoryInfoRequestRecord[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactoryInfoRequestRow>(
      `SELECT id, tenant_id, submission_id, round, questions, answered_at, created_at
         FROM factory_info_requests
        WHERE submission_id = $1
        ORDER BY round ASC`,
      [submissionId],
    );
    return result.rows.map(rowToInfoRequest);
  });
}
