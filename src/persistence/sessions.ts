// Operator-session persistence. Sessions are created via the privileged
// auth pool (since at session-creation time we want to insert with
// confirmed operator+tenant ids, mirroring magic-link redemption). Reads
// after authentication occur via the auth pool too — RLS on
// operator_sessions does protect against cross-tenant reads, but the
// session validation happens before tenant context is established.

import type { OperatorId, TenantId } from '../domain/types.js';
import { operatorId as toOperatorId, tenantId as toTenantId } from '../domain/types.js';
import { hashToken } from '../web/auth/tokens.js';
import { getAuthPool } from './auth-pool.js';

declare const sessionBrand: unique symbol;
export type SessionId = string & { readonly [sessionBrand]: 'SessionId' };
export const sessionId = (s: string): SessionId => s as SessionId;

export interface OperatorSession {
  readonly id: SessionId;
  readonly operatorId: OperatorId;
  readonly tenantId: TenantId;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly lastSeenAt: Date;
  readonly revokedAt: Date | null;
}

interface SessionRow {
  readonly id: string;
  readonly operator_id: string;
  readonly tenant_id: string;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly last_seen_at: Date;
  readonly revoked_at: Date | null;
}

function rowToSession(row: SessionRow): OperatorSession {
  return {
    id: sessionId(row.id),
    operatorId: toOperatorId(row.operator_id),
    tenantId: toTenantId(row.tenant_id),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
}

export interface CreateSessionArgs {
  readonly operatorId: OperatorId;
  readonly tenantId: TenantId;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  // 90-day absolute expiry by default. Inactivity expiry (30 days from
  // last_seen_at) is enforced separately on validation.
  readonly absoluteTtlMs?: number;
}

export interface CreatedSession {
  readonly token: string; // plaintext, set as cookie value once
  readonly sessionId: SessionId;
  readonly expiresAt: Date;
}

const DEFAULT_ABSOLUTE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const INACTIVITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function createSession(args: CreateSessionArgs): Promise<CreatedSession> {
  const { generateToken } = await import('../web/auth/tokens.js');
  const token = generateToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + (args.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS));
  const result = await getAuthPool().query<{ id: string }>(
    `INSERT INTO operator_sessions
        (operator_id, tenant_id, token_hash, expires_at, created_ip, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      args.operatorId,
      args.tenantId,
      tokenHash,
      expiresAt,
      args.ipAddress ?? null,
      args.userAgent ?? null,
    ],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error('insert session returned no row');
  return { token, sessionId: sessionId(id), expiresAt };
}

// Validate a presented token. Returns the live session and updates
// last_seen_at to now. Returns null if the token is invalid, expired
// (absolute or inactivity), or revoked.
export async function validateSession(token: string): Promise<OperatorSession | null> {
  const tokenHash = hashToken(token);
  const inactivityMs = INACTIVITY_TTL_MS;
  const result = await getAuthPool().query<SessionRow>(
    `UPDATE operator_sessions
        SET last_seen_at = now()
      WHERE token_hash = $1
        AND revoked_at IS NULL
        AND expires_at > now()
        AND last_seen_at > (now() - ($2::bigint || ' milliseconds')::interval)
    RETURNING id, operator_id, tenant_id, created_at, expires_at, last_seen_at, revoked_at`,
    [tokenHash, inactivityMs.toString()],
  );
  const row = result.rows[0];
  return row ? rowToSession(row) : null;
}

export async function revokeSession(id: SessionId, reason?: string): Promise<void> {
  await getAuthPool().query(
    `UPDATE operator_sessions
        SET revoked_at = now(), revoked_reason = $2
      WHERE id = $1
        AND revoked_at IS NULL`,
    [id, reason ?? null],
  );
}

export async function revokeAllForOperator(
  operatorIdValue: OperatorId,
  reason?: string,
): Promise<void> {
  await getAuthPool().query(
    `UPDATE operator_sessions
        SET revoked_at = now(), revoked_reason = $2
      WHERE operator_id = $1
        AND revoked_at IS NULL`,
    [operatorIdValue, reason ?? null],
  );
}
