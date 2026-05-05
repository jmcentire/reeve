// Persistence for the business-analyst's saved Q&A. Append-only:
// every analysis is recorded; no UPDATE / DELETE allowed at the
// application role. The analyst chat appends one row per Q&A pair
// so the operator can revisit past analyses; the saved-reports
// page lists them ordered by created_at.

import type { OperatorId, TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface BusinessAnalysis {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly askedByOperatorId: OperatorId;
  readonly question: string;
  readonly answer: string;
  readonly structuredData: Readonly<Record<string, unknown>>;
  readonly toolsCalled: readonly string[];
  readonly tokensIn: number | null;
  readonly tokensOut: number | null;
  readonly createdAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly asked_by_operator_id: string;
  readonly question: string;
  readonly answer: string;
  readonly structured_data: Readonly<Record<string, unknown>>;
  readonly tools_called: readonly string[];
  readonly tokens_in: number | null;
  readonly tokens_out: number | null;
  readonly created_at: Date;
}

function rowTo(row: Row): BusinessAnalysis {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    askedByOperatorId: row.asked_by_operator_id as OperatorId,
    question: row.question,
    answer: row.answer,
    structuredData: row.structured_data,
    toolsCalled: row.tools_called,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    createdAt: row.created_at,
  };
}

export interface SaveAnalysisArgs {
  readonly askedByOperatorId: OperatorId;
  readonly question: string;
  readonly answer: string;
  readonly structuredData?: Readonly<Record<string, unknown>>;
  readonly toolsCalled?: readonly string[];
  readonly tokensIn?: number | null;
  readonly tokensOut?: number | null;
}

export async function saveBusinessAnalysis(
  tenantId: TenantId,
  args: SaveAnalysisArgs,
): Promise<BusinessAnalysis> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO business_analyses
         (tenant_id, asked_by_operator_id, question, answer,
          structured_data, tools_called, tokens_in, tokens_out)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, tenant_id, asked_by_operator_id, question, answer,
                 structured_data, tools_called, tokens_in, tokens_out, created_at`,
      [
        tenantId,
        args.askedByOperatorId,
        args.question,
        args.answer,
        args.structuredData ?? {},
        args.toolsCalled ?? [],
        args.tokensIn ?? null,
        args.tokensOut ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert business_analysis returned no row');
    return rowTo(row);
  });
}

export interface ListAnalysesOptions {
  readonly limit?: number;
  readonly askedByOperatorId?: OperatorId;
}

export async function listBusinessAnalyses(
  tenantId: TenantId,
  options: ListAnalysesOptions = {},
): Promise<readonly BusinessAnalysis[]> {
  const limit = options.limit ?? 50;
  return withTenant(tenantId, async (client) => {
    if (options.askedByOperatorId) {
      const result = await client.query<Row>(
        `SELECT id, tenant_id, asked_by_operator_id, question, answer,
                structured_data, tools_called, tokens_in, tokens_out, created_at
           FROM business_analyses
          WHERE asked_by_operator_id = $1
          ORDER BY created_at DESC
          LIMIT $2`,
        [options.askedByOperatorId, limit],
      );
      return result.rows.map(rowTo);
    }
    const result = await client.query<Row>(
      `SELECT id, tenant_id, asked_by_operator_id, question, answer,
              structured_data, tools_called, tokens_in, tokens_out, created_at
         FROM business_analyses
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit],
    );
    return result.rows.map(rowTo);
  });
}

export async function getBusinessAnalysisById(
  tenantId: TenantId,
  id: string,
): Promise<BusinessAnalysis | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, asked_by_operator_id, question, answer,
              structured_data, tools_called, tokens_in, tokens_out, created_at
         FROM business_analyses
        WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowTo(row) : null;
  });
}
