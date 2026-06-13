// Tenant lifecycle. Most tenant operations require existing tenant context,
// but tenant CREATION is necessarily a system operation — at the moment we
// create a tenant, no tenant context exists yet.
//
// Tenant lookups by id can also happen pre-context (the auth flow looks
// up the tenant of the operator-by-email; that lookup needs a SECURITY
// DEFINER path). For now, this file provides:
//   - createTenant: system-mode INSERT
//   - getTenantById: tenant-mode SELECT (the regular path; RLS verifies)

import type {
  BillingState,
  ProvisioningState,
  ReceptionistVoiceProfileId,
  SecurityState,
  Tenant,
  TenantId,
  TenantStatus,
  VoiceMode,
} from '../domain/types.js';
import { tenantId as toTenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';
import { withSystem, withTenant } from './tenant-context.js';

interface CreateTenantInput {
  readonly name: string;
  readonly timezone?: string;
  readonly status?: TenantStatus;
  // SaaS provisioning core: a genuinely new tenant is born 'unprovisioned'
  // (the default). The test fixture, which wants ready+active tenants, passes
  // 'ready' explicitly. Note the COLUMN default is 'ready' (it governs the
  // ADD COLUMN backfill of pre-existing rows); createTenant defaults the
  // INSERT to 'unprovisioned' so a freshly-minted tenant is honestly unwired.
  readonly provisioningState?: ProvisioningState;
  // New tenants are not entitled to external actions until Stripe webhook
  // authority says otherwise. The schema default remains 'active' only for
  // the ADD COLUMN backfill of pre-existing tenants; inserts must be explicit.
  readonly billingState?: BillingState;
  // Honest security_state (kindex 69d1858ffdd1): a genuinely new tenant is
  // FAIL-CLOSED — born 'keys_missing' until the credential-health verifier
  // confirms required send credentials are present, so it cannot get effective
  // external authority before verification. The schema default stays 'healthy'
  // only for the ADD COLUMN backfill of pre-existing rows; inserts are explicit.
  // The test fixture opts into 'healthy'.
  readonly securityState?: SecurityState;
}

interface TenantRow {
  readonly id: string;
  readonly name: string;
  readonly status: TenantStatus;
  readonly timezone: string;
  readonly voice_mode: VoiceMode;
  readonly receptionist_voice_profile: ReceptionistVoiceProfileId;
  readonly hours_text: string;
  readonly contact_email: string | null;
  readonly contact_phone: string | null;
  readonly vertical_id: string | null;
  readonly provisioning_state: ProvisioningState;
  readonly billing_state: BillingState;
  readonly security_state: SecurityState;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const TENANT_COLS =
  'id, name, status, timezone, voice_mode, receptionist_voice_profile, hours_text, contact_email, contact_phone, vertical_id, provisioning_state, billing_state, security_state, created_at, updated_at';

function rowToTenant(row: TenantRow): Tenant {
  return {
    id: toTenantId(row.id),
    name: row.name,
    status: row.status,
    timezone: row.timezone,
    voiceMode: row.voice_mode,
    receptionistVoiceProfile: row.receptionist_voice_profile,
    hoursText: row.hours_text,
    contactEmail: row.contact_email,
    contactPhone: row.contact_phone,
    verticalId: row.vertical_id,
    provisioningState: row.provisioning_state,
    billingState: row.billing_state,
    securityState: row.security_state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// System-mode insert. Creating a tenant is a privileged operation; in the
// production app it is initiated by the signup flow (Sprint 2) which has
// already authenticated the operator at a higher level.
export async function createTenant(input: CreateTenantInput): Promise<Tenant> {
  return withSystem(async (client) => {
    // Use a session-local privilege escalation: the application role does not
    // have BYPASSRLS, so we cannot insert into tenants without setting up
    // a context first. Use a transient self-referential context: insert into
    // tenants returning id, and that id IS the tenant context for this row.
    //
    // Implementation: do an insert with a synthetic UUID, set context to
    // that UUID, and run the insert.
    await client.query('BEGIN');
    try {
      const idResult = await client.query<{ id: string }>('SELECT gen_random_uuid() AS id');
      const newId = idResult.rows[0]?.id;
      if (!newId) {
        throw new Error('failed to generate tenant id');
      }
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [newId]);
      const result = await client.query<TenantRow>(
        `INSERT INTO tenants (id, name, status, timezone, provisioning_state, billing_state, security_state)
         VALUES ($1, $2, COALESCE($3, 'pending'), COALESCE($4, 'America/Chicago'), COALESCE($5, 'unprovisioned'), COALESCE($6, 'none'), COALESCE($7, 'keys_missing'))
         RETURNING ${TENANT_COLS}`,
        [
          newId,
          input.name,
          input.status ?? null,
          input.timezone ?? null,
          input.provisioningState ?? null,
          input.billingState ?? null,
          input.securityState ?? null,
        ],
      );
      await client.query('COMMIT');
      const row = result.rows[0];
      if (!row) throw new Error('insert tenant returned no row');
      return rowToTenant(row);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });
}

// Rename a tenant. Used by the onboarder agent once the operator
// supplies a business name; the tenant exists from signup with a
// placeholder name and gets renamed on step 1 of onboarding.
export async function setTenantName(id: TenantId, name: string): Promise<Tenant> {
  return withTenant(id, async (client) => {
    const result = await client.query<TenantRow>(
      `UPDATE tenants SET name = $2
        WHERE id = $1
        RETURNING ${TENANT_COLS}`,
      [id, name],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`tenant ${id} not found`);
    return rowToTenant(row);
  });
}

// Set the tenant's voice answer mode. Tenant-context required (the
// caller is the operator, not a system job).
export async function setTenantVoiceMode(id: TenantId, mode: VoiceMode): Promise<Tenant> {
  return withTenant(id, async (client) => {
    const result = await client.query<TenantRow>(
      `UPDATE tenants SET voice_mode = $2
        WHERE id = $1
        RETURNING ${TENANT_COLS}`,
      [id, mode],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`tenant ${id} not found`);
    return rowToTenant(row);
  });
}

// Set the tenant's receptionist voice profile. Drives the receptionist
// drafting register; takes effect on the next inbound message because
// the receptionist's prompt loader reads the tenant's profile per call
// (no caching). Operators change it from the settings page.
export async function setTenantReceptionistVoiceProfile(
  id: TenantId,
  profile: ReceptionistVoiceProfileId,
): Promise<Tenant> {
  return withTenant(id, async (client) => {
    const result = await client.query<TenantRow>(
      `UPDATE tenants SET receptionist_voice_profile = $2
        WHERE id = $1
        RETURNING ${TENANT_COLS}`,
      [id, profile],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`tenant ${id} not found`);
    return rowToTenant(row);
  });
}

// Sets the canonical hours + contact info that the public profile
// page (and any other surface that needs to show the operator's
// public face) renders from. Called by the public-profile editor.
// Pass null/empty to clear a field.
export interface SetTenantPublicContactArgs {
  readonly hoursText: string;
  readonly contactEmail: string | null;
  readonly contactPhone: string | null;
}

export async function setTenantPublicContact(
  id: TenantId,
  args: SetTenantPublicContactArgs,
): Promise<Tenant> {
  return withTenant(id, async (client) => {
    const result = await client.query<TenantRow>(
      `UPDATE tenants
          SET hours_text = $2, contact_email = $3, contact_phone = $4
        WHERE id = $1
        RETURNING ${TENANT_COLS}`,
      [id, args.hoursText, args.contactEmail, args.contactPhone],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`tenant ${id} not found`);
    return rowToTenant(row);
  });
}

export async function getTenantById(id: TenantId): Promise<Tenant | null> {
  return withTenant(id, async (client) => {
    const result = await client.query<TenantRow>(
      `SELECT ${TENANT_COLS} FROM tenants WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToTenant(row) : null;
  });
}

// Privileged cross-tenant lister. Used by scheduler cycles that iterate
// every tenant (morning summary, etc.). Bypasses RLS the same way
// listShippableActions does; application code outside src/jobs/ should
// not call this.
export async function listAllActiveTenants(): Promise<readonly Tenant[]> {
  const result = await getAuthPool().query<TenantRow>(
    `SELECT ${TENANT_COLS}
       FROM tenants
      WHERE status = 'active'
      ORDER BY created_at ASC`,
  );
  return result.rows.map(rowToTenant);
}

// Privileged cross-tenant lister for the platform-admin (super-admin)
// console. Unlike listAllActiveTenants, this returns tenants in EVERY
// status (pending/active/suspended/archived) so the founder sees the
// whole estate, including suspended/archived tenants that need
// attention. Bypasses RLS via the auth pool the same way
// listAllActiveTenants does; the caller (the admin console) is gated
// behind the fail-closed platform-admin allowlist, which is where the
// authority check lives. Newest-first so freshly-provisioned tenants
// surface at the top of the list.
export async function listAllTenants(): Promise<readonly Tenant[]> {
  const result = await getAuthPool().query<TenantRow>(
    `SELECT ${TENANT_COLS}
       FROM tenants
      ORDER BY created_at DESC`,
  );
  return result.rows.map(rowToTenant);
}
