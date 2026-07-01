// Explicit least-privilege grant catalog for the BYPASSRLS auth pool.
//
// `reeve_auth` is intentionally powerful across tenant boundaries, but it
// should not inherit blanket DML on every public table. Keep this catalog
// aligned with the actual getAuthPool() call sites. The integration/e2e
// harness runs under reeve_auth and the grant meta-test compares the live
// database role to this list.

export type TablePrivilege = 'SELECT' | 'INSERT';

export interface ReeveAuthTableGrant {
  readonly table: string;
  readonly privileges: readonly TablePrivilege[];
  readonly updateColumns?: readonly string[];
}

export const REEVE_AUTH_TABLE_GRANTS: readonly ReeveAuthTableGrant[] = [
  // Auth flows before tenant context exists.
  { table: 'operators', privileges: ['SELECT', 'INSERT'] },
  {
    table: 'operator_invites',
    privileges: ['SELECT'],
    updateColumns: ['accepted_at', 'accepted_operator_id'],
  },
  {
    table: 'operator_sessions',
    privileges: ['SELECT', 'INSERT'],
    updateColumns: ['last_seen_at', 'revoked_at', 'revoked_reason'],
  },
  {
    table: 'magic_links',
    privileges: ['SELECT', 'INSERT'],
    updateColumns: ['redeemed_at', 'redeemed_ip'],
  },
  { table: 'oauth_pending_states', privileges: ['SELECT'], updateColumns: ['redeemed_at'] },
  { table: 'auth_events', privileges: ['INSERT'] },

  // Pre-tenant marketing/demo surfaces.
  {
    table: 'beta_interest',
    privileges: ['SELECT', 'INSERT'],
    updateColumns: ['ingested_message_id'],
  },
  {
    table: 'demo_chat_session',
    privileges: ['SELECT', 'INSERT'],
    updateColumns: [
      'state',
      'message_count',
      'message_budget',
      'locked_reason',
      'registered_beta_interest_id',
      'locked_at',
    ],
  },
  { table: 'demo_chat_message', privileges: ['SELECT', 'INSERT'] },
  {
    table: 'demo_chat_blacklist',
    privileges: ['SELECT', 'INSERT'],
    updateColumns: ['reason', 'blacklisted_at', 'expires_at'],
  },
  { table: 'demo_chat_cost_ledger', privileges: ['SELECT', 'INSERT'] },

  // Cross-tenant read/lease paths.
  { table: 'actions', privileges: ['SELECT'], updateColumns: ['ship_lease_until'] },
  { table: 'customers', privileges: ['SELECT'] },
  { table: 'customer_emails', privileges: ['SELECT'] },
  { table: 'customer_phones', privileges: ['SELECT'] },
  { table: 'messages', privileges: ['SELECT'] },
  { table: 'platform_billing_subscriptions', privileges: ['SELECT'] },
  { table: 'signet_vault_stub', privileges: ['SELECT'] },
  { table: 'tenant_public_profiles', privileges: ['SELECT'] },
  { table: 'tenants', privileges: ['SELECT'] },

  // Platform-admin gate: membership check (src/web/admin/platform-admin.ts).
  // SELECT only — provisioning into platform_admins is an owner-level op,
  // never done by the runtime auth pool.
  { table: 'platform_admins', privileges: ['SELECT'] },

  // Stack-wide audit/attestation metadata.
  {
    table: 'events',
    privileges: ['SELECT'],
    updateColumns: ['chronicler_shipped_at', 'tessera_attested_at', 'tessera_batch_id'],
  },
  {
    table: 'tessera_receipts',
    privileges: ['SELECT', 'INSERT'],
    updateColumns: ['r2_key', 'r2_uploaded_at'],
  },
  {
    table: 'witness_decisions',
    privileges: ['SELECT', 'INSERT'],
    updateColumns: [
      'first_operator',
      'first_at',
      'first_rationale',
      'first_answer',
      'second_operator',
      'second_at',
      'second_rationale',
      'second_answer',
      'status',
      'closed_reason',
      'closed_at',
      'ack_at',
      'ack_surface',
      'ack_operator',
      'fallback_fired_at',
    ],
  },
] as const;
