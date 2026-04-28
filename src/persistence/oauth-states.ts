// OAuth state token persistence. State tokens are 256-bit random values
// issued before redirecting to a vendor's OAuth consent URL and verified
// atomically on callback (CSRF protection). Single-use, 5-minute default
// expiry. Hashed at rest; only the plaintext is ever shown to the vendor.

import type { OperatorId, TenantId } from '../domain/types.js';
import { hashToken } from '../web/auth/tokens.js';
import { withTenant } from './tenant-context.js';

const DEFAULT_TTL_MS = 5 * 60 * 1000;

export interface OauthPendingState {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly operatorId: OperatorId;
  readonly vendor: string;
  readonly redirectUri: string;
  readonly expiresAt: Date;
  readonly redeemedAt: Date | null;
}

export interface IssueOauthStateArgs {
  readonly tenantId: TenantId;
  readonly operatorId: OperatorId;
  readonly vendor: string;
  readonly redirectUri: string;
  readonly ttlMs?: number;
}

export interface IssuedOauthState {
  readonly id: string;
  readonly state: string; // plaintext, to be embedded in OAuth URL
  readonly expiresAt: Date;
}

interface StateRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly operator_id: string;
  readonly vendor: string;
  readonly redirect_uri: string;
  readonly expires_at: Date;
  readonly redeemed_at: Date | null;
}

export async function issueOauthState(args: IssueOauthStateArgs): Promise<IssuedOauthState> {
  const { generateToken } = await import('../web/auth/tokens.js');
  const state = generateToken();
  const stateHash = hashToken(state);
  const expiresAt = new Date(Date.now() + (args.ttlMs ?? DEFAULT_TTL_MS));
  const id = await withTenant(args.tenantId, async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO oauth_pending_states
          (tenant_id, operator_id, vendor, state_hash, redirect_uri, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [args.tenantId, args.operatorId, args.vendor, stateHash, args.redirectUri, expiresAt],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert oauth_pending_state returned no row');
    return row.id;
  });
  return { id, state, expiresAt };
}

// Redeems an OAuth state. Returns the state row iff it exists, is unredeemed,
// and unexpired. Sets redeemed_at atomically. Note: this query bypasses RLS
// because the callback may arrive from a session whose tenant context
// matches; we look up via the auth pool to keep CSRF verification
// independent of session state.
export async function redeemOauthState(args: {
  state: string;
  expectedOperatorId: OperatorId;
  expectedVendor: string;
}): Promise<OauthPendingState | null> {
  const { getAuthPool } = await import('./auth-pool.js');
  const stateHash = hashToken(args.state);
  const result = await getAuthPool().query<StateRow>(
    `UPDATE oauth_pending_states
        SET redeemed_at = now()
      WHERE state_hash = $1
        AND operator_id = $2
        AND vendor = $3
        AND redeemed_at IS NULL
        AND expires_at > now()
    RETURNING id, tenant_id, operator_id, vendor, redirect_uri, expires_at, redeemed_at`,
    [stateHash, args.expectedOperatorId, args.expectedVendor],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    operatorId: row.operator_id as OperatorId,
    vendor: row.vendor,
    redirectUri: row.redirect_uri,
    expiresAt: row.expires_at,
    redeemedAt: row.redeemed_at,
  };
}
