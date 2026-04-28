// Magic-link persistence. Single-use enforced by atomic UPDATE on
// redemption: only the row whose redeemed_at is NULL and expires_at is in
// the future will match the WHERE clause and be returned. A second
// redemption attempt finds no rows.
//
// All queries use the privileged auth pool; magic_links has no tenant_id
// and no RLS by design.

import { hashToken } from '../web/auth/tokens.js';
import { getAuthPool } from './auth-pool.js';

export type MagicLinkPurpose = 'signup' | 'login';

export interface MagicLink {
  readonly id: string;
  readonly email: string;
  readonly purpose: MagicLinkPurpose;
  readonly pendingSignupPayload: Record<string, unknown> | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly redeemedAt: Date | null;
}

interface MagicLinkRow {
  readonly id: string;
  readonly email: string;
  readonly purpose: MagicLinkPurpose;
  readonly pending_signup_payload: Record<string, unknown> | null;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly redeemed_at: Date | null;
}

function rowToMagicLink(row: MagicLinkRow): MagicLink {
  return {
    id: row.id,
    email: row.email,
    purpose: row.purpose,
    pendingSignupPayload: row.pending_signup_payload,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    redeemedAt: row.redeemed_at,
  };
}

export interface IssueMagicLinkArgs {
  readonly email: string;
  readonly purpose: MagicLinkPurpose;
  readonly pendingSignupPayload?: Record<string, unknown>;
  readonly ipAddress?: string | null;
  // 15 minutes by default. Caller may override per use case.
  readonly ttlMs?: number;
}

export interface IssuedMagicLink {
  readonly id: string;
  readonly token: string; // plaintext, shown to user once
  readonly expiresAt: Date;
}

const DEFAULT_TTL_MS = 15 * 60 * 1000;

export async function issueMagicLink(args: IssueMagicLinkArgs): Promise<IssuedMagicLink> {
  // Lazy-import the token generator to avoid a circular import at load time.
  const { generateToken } = await import('../web/auth/tokens.js');
  const token = generateToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + (args.ttlMs ?? DEFAULT_TTL_MS));
  const result = await getAuthPool().query<{ id: string }>(
    `INSERT INTO magic_links
        (email, token_hash, purpose, pending_signup_payload, expires_at, created_ip)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)
     RETURNING id`,
    [
      args.email,
      tokenHash,
      args.purpose,
      args.pendingSignupPayload ? JSON.stringify(args.pendingSignupPayload) : null,
      expiresAt,
      args.ipAddress ?? null,
    ],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error('insert magic_link returned no row');
  return { id, token, expiresAt };
}

// Atomic redemption: returns the magic link iff the token is valid,
// unredeemed, and unexpired. Sets redeemed_at and redeemed_ip. Returns
// null otherwise (expired, already-redeemed, or wrong token).
export async function redeemMagicLink(
  token: string,
  ipAddress?: string | null,
): Promise<MagicLink | null> {
  const tokenHash = hashToken(token);
  const result = await getAuthPool().query<MagicLinkRow>(
    `UPDATE magic_links
        SET redeemed_at = now(), redeemed_ip = $2
      WHERE token_hash = $1
        AND redeemed_at IS NULL
        AND expires_at > now()
    RETURNING id, email, purpose, pending_signup_payload,
              created_at, expires_at, redeemed_at`,
    [tokenHash, ipAddress ?? null],
  );
  const row = result.rows[0];
  return row ? rowToMagicLink(row) : null;
}
