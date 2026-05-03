// Demo-chat persistence. Pre-tenant tables for the marketing-site
// chat surface: session, messages, IP blacklist, cost ledger.
// Access goes through the auth pool (no RLS scope — visitors don't
// have tenants).

import { getAuthPool } from './auth-pool.js';

export type DemoChatState = 'pending' | 'soft_rejected' | 'approved' | 'locked';
export type DemoChatRole = 'visitor' | 'agent' | 'supervisor' | 'system';
export type DemoChatCallKind = 'supervisor_intent' | 'supervisor_quality' | 'receptionist';

export interface DemoChatSession {
  readonly id: string;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly state: DemoChatState;
  readonly messageCount: number;
  readonly messageBudget: 3 | 7;
  readonly lockedAt: Date | null;
  readonly lockedReason: string | null;
  readonly registeredBetaInterestId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface SessionRow {
  readonly id: string;
  readonly ip_address: string | null;
  readonly user_agent: string | null;
  readonly state: DemoChatState;
  readonly message_count: number;
  readonly message_budget: 3 | 7;
  readonly locked_at: Date | null;
  readonly locked_reason: string | null;
  readonly registered_beta_interest_id: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const SESSION_COLUMNS = `id, ip_address, user_agent, state, message_count,
  message_budget, locked_at, locked_reason, registered_beta_interest_id,
  created_at, updated_at`;

function rowToSession(row: SessionRow): DemoChatSession {
  return {
    id: row.id,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    state: row.state,
    messageCount: row.message_count,
    messageBudget: row.message_budget,
    lockedAt: row.locked_at,
    lockedReason: row.locked_reason,
    registeredBetaInterestId: row.registered_beta_interest_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createDemoChatSession(args: {
  readonly id?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
}): Promise<DemoChatSession> {
  const result = await getAuthPool().query<SessionRow>(
    `INSERT INTO demo_chat_session (id, ip_address, user_agent)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3)
       RETURNING ${SESSION_COLUMNS}`,
    [args.id ?? null, args.ipAddress ?? null, args.userAgent ?? null],
  );
  const row = result.rows[0];
  if (!row) throw new Error('createDemoChatSession: no row returned');
  return rowToSession(row);
}

export async function getDemoChatSession(id: string): Promise<DemoChatSession | null> {
  const result = await getAuthPool().query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM demo_chat_session WHERE id = $1`,
    [id],
  );
  const row = result.rows[0];
  return row ? rowToSession(row) : null;
}

export interface UpdateDemoChatSessionArgs {
  readonly state?: DemoChatState;
  readonly messageCount?: number;
  readonly messageBudget?: 3 | 7;
  readonly lockedReason?: string;
  readonly registeredBetaInterestId?: string;
}

// Atomic session update. Each field is optional; only the supplied
// ones are written. locked_at is set automatically when state
// transitions to 'locked'.
export async function updateDemoChatSession(
  id: string,
  args: UpdateDemoChatSessionArgs,
): Promise<DemoChatSession> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  if (args.state !== undefined) {
    params.push(args.state);
    sets.push(`state = $${params.length}`);
    if (args.state === 'locked') {
      sets.push('locked_at = COALESCE(locked_at, now())');
    }
  }
  if (args.messageCount !== undefined) {
    params.push(args.messageCount);
    sets.push(`message_count = $${params.length}`);
  }
  if (args.messageBudget !== undefined) {
    params.push(args.messageBudget);
    sets.push(`message_budget = $${params.length}`);
  }
  if (args.lockedReason !== undefined) {
    params.push(args.lockedReason);
    sets.push(`locked_reason = $${params.length}`);
  }
  if (args.registeredBetaInterestId !== undefined) {
    params.push(args.registeredBetaInterestId);
    sets.push(`registered_beta_interest_id = $${params.length}`);
  }
  if (sets.length === 0) {
    const existing = await getDemoChatSession(id);
    if (!existing) throw new Error(`updateDemoChatSession: session ${id} not found`);
    return existing;
  }
  const result = await getAuthPool().query<SessionRow>(
    `UPDATE demo_chat_session
        SET ${sets.join(', ')}
      WHERE id = $1
      RETURNING ${SESSION_COLUMNS}`,
    params,
  );
  const row = result.rows[0];
  if (!row) throw new Error(`updateDemoChatSession: session ${id} not found`);
  return rowToSession(row);
}

// ---- Messages ----

export interface DemoChatMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly role: DemoChatRole;
  readonly body: string;
  readonly meta: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
}

interface MessageRow {
  readonly id: string;
  readonly session_id: string;
  readonly role: DemoChatRole;
  readonly body: string;
  readonly meta: Record<string, unknown>;
  readonly created_at: Date;
}

export async function appendDemoChatMessage(args: {
  readonly sessionId: string;
  readonly role: DemoChatRole;
  readonly body: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}): Promise<DemoChatMessage> {
  const result = await getAuthPool().query<MessageRow>(
    `INSERT INTO demo_chat_message (session_id, role, body, meta)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING id, session_id, role, body, meta, created_at`,
    [args.sessionId, args.role, args.body, JSON.stringify(args.meta ?? {})],
  );
  const row = result.rows[0];
  if (!row) throw new Error('appendDemoChatMessage: no row returned');
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    body: row.body,
    meta: row.meta,
    createdAt: row.created_at,
  };
}

export async function listDemoChatMessages(sessionId: string): Promise<readonly DemoChatMessage[]> {
  const result = await getAuthPool().query<MessageRow>(
    `SELECT id, session_id, role, body, meta, created_at
       FROM demo_chat_message
      WHERE session_id = $1
      ORDER BY created_at ASC`,
    [sessionId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    body: row.body,
    meta: row.meta,
    createdAt: row.created_at,
  }));
}

// ---- IP blacklist ----

export interface BlacklistEntry {
  readonly ipAddress: string;
  readonly reason: string;
  readonly blacklistedAt: Date;
  readonly expiresAt: Date;
}

export async function isIpBlacklisted(ipAddress: string): Promise<boolean> {
  const result = await getAuthPool().query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM demo_chat_blacklist
      WHERE ip_address = $1
        AND expires_at > now()`,
    [ipAddress],
  );
  return Number(result.rows[0]?.count ?? '0') > 0;
}

export async function blacklistIp(args: {
  readonly ipAddress: string;
  readonly reason: string;
  readonly durationMs?: number;
}): Promise<void> {
  const ms = args.durationMs ?? 24 * 60 * 60 * 1000;
  await getAuthPool().query(
    `INSERT INTO demo_chat_blacklist (ip_address, reason, expires_at)
       VALUES ($1, $2, now() + ($3 || ' milliseconds')::interval)
       ON CONFLICT (ip_address) DO UPDATE
         SET reason = EXCLUDED.reason,
             blacklisted_at = now(),
             expires_at = EXCLUDED.expires_at`,
    [args.ipAddress, args.reason, ms.toString()],
  );
}

// ---- Cost ledger ----

export async function appendCostLedger(args: {
  readonly sessionId: string;
  readonly callKind: DemoChatCallKind;
  readonly costMicroUsd: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedTokens?: number;
}): Promise<void> {
  await getAuthPool().query(
    `INSERT INTO demo_chat_cost_ledger
        (session_id, call_kind, cost_micro_usd, input_tokens, output_tokens, cached_tokens)
       VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      args.sessionId,
      args.callKind,
      args.costMicroUsd,
      args.inputTokens ?? null,
      args.outputTokens ?? null,
      args.cachedTokens ?? null,
    ],
  );
}

// Today's cumulative spend in dollars. Compared against the daily
// ceiling before each LLM call. Today = UTC date (simple; the
// ceiling is rough enough that timezone subtlety doesn't matter).
export async function todaySpendUsd(): Promise<number> {
  const result = await getAuthPool().query<{ total: string }>(
    `SELECT COALESCE(SUM(cost_micro_usd), 0)::text AS total
       FROM demo_chat_cost_ledger
      WHERE occurred_at >= date_trunc('day', now() AT TIME ZONE 'UTC')`,
  );
  return Number(result.rows[0]?.total ?? '0') / 1_000_000;
}

// Recent IP-rejection count. Used by the abuse-mitigation layer to
// auto-blacklist after 3 fast-failure or supervisor-rejection
// events from the same IP within an hour.
export async function recentRejectionsForIp(
  ipAddress: string,
  windowMs = 60 * 60 * 1000,
): Promise<number> {
  const result = await getAuthPool().query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM demo_chat_message m
       JOIN demo_chat_session s ON m.session_id = s.id
      WHERE s.ip_address = $1
        AND m.role = 'supervisor'
        AND (m.meta->>'verdict' = 'soft_rejected' OR m.meta->>'verdict' = 'locked')
        AND m.created_at > now() - ($2 || ' milliseconds')::interval`,
    [ipAddress, windowMs.toString()],
  );
  return Number(result.rows[0]?.count ?? '0');
}
