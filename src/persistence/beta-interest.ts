// Beta-interest persistence. Pre-tenant lead-capture surface.
// Submissions land here from the marketing site's safety page;
// the founder reviews them through the operator queue (when the
// founder's tenant is configured) or via an admin sweep (when
// it isn't).
//
// The table is NOT tenant-scoped — leads arrive before the
// submitter has a tenant of their own. Reads use the auth pool
// (BYPASSRLS) since the table lives outside the RLS regime
// entirely. Production access is gated at the application layer.

import { getAuthPool } from './auth-pool.js';

export type BetaInterestDisposition = 'pending' | 'contacted' | 'onboarded' | 'declined';

export interface BetaInterest {
  readonly id: string;
  readonly email: string;
  readonly businessName: string;
  readonly vertical: string | null;
  readonly notes: string | null;
  readonly source: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly disposition: BetaInterestDisposition;
  readonly ingestedMessageId: string | null;
  readonly createdAt: Date;
  readonly contactedAt: Date | null;
}

interface Row {
  readonly id: string;
  readonly email: string;
  readonly business_name: string;
  readonly vertical: string | null;
  readonly notes: string | null;
  readonly source: string | null;
  readonly ip_address: string | null;
  readonly user_agent: string | null;
  readonly disposition: BetaInterestDisposition;
  readonly ingested_message_id: string | null;
  readonly created_at: Date;
  readonly contacted_at: Date | null;
}

const COLUMNS = `id, email, business_name, vertical, notes, source,
  ip_address, user_agent, disposition, ingested_message_id,
  created_at, contacted_at`;

function rowToInterest(row: Row): BetaInterest {
  return {
    id: row.id,
    email: row.email,
    businessName: row.business_name,
    vertical: row.vertical,
    notes: row.notes,
    source: row.source,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    disposition: row.disposition,
    ingestedMessageId: row.ingested_message_id,
    createdAt: row.created_at,
    contactedAt: row.contacted_at,
  };
}

export interface AppendBetaInterestArgs {
  readonly email: string;
  readonly businessName: string;
  readonly vertical?: string | null;
  readonly notes?: string | null;
  readonly source?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
}

// Inserts a new beta-interest row. Returns the persisted record so
// the caller can use the id for downstream actions (synthesizing
// the inbound email in the founder's tenant).
export async function appendBetaInterest(args: AppendBetaInterestArgs): Promise<BetaInterest> {
  const result = await getAuthPool().query<Row>(
    `INSERT INTO beta_interest
        (email, business_name, vertical, notes, source, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${COLUMNS}`,
    [
      args.email,
      args.businessName,
      args.vertical ?? null,
      args.notes ?? null,
      args.source ?? null,
      args.ipAddress ?? null,
      args.userAgent ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('appendBetaInterest: no row returned');
  return rowToInterest(row);
}

// Records the synthesized inbound message id on the
// beta-interest row so audit traces correlate the lead with the
// founder's queue item.
export async function setIngestedMessage(id: string, messageId: string): Promise<void> {
  await getAuthPool().query('UPDATE beta_interest SET ingested_message_id = $2 WHERE id = $1', [
    id,
    messageId,
  ]);
}

export interface ListBetaInterestArgs {
  readonly disposition?: BetaInterestDisposition;
  readonly limit?: number;
}

export async function listBetaInterest(
  args: ListBetaInterestArgs = {},
): Promise<readonly BetaInterest[]> {
  const limit = args.limit ?? 100;
  const params: unknown[] = [limit];
  let where = '';
  if (args.disposition !== undefined) {
    params.unshift(args.disposition);
    where = 'WHERE disposition = $1';
  }
  const result = await getAuthPool().query<Row>(
    `SELECT ${COLUMNS}
       FROM beta_interest
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(rowToInterest);
}
