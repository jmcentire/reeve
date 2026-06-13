// Persists the operator's chosen vertical archetype on the tenant
// row. The catalog (src/domain/vertical-catalog.ts) is the source
// of truth for which vertical ids exist; this module's job is to
// validate against the catalog before writing and to expose a
// typed read.
//
// Falls back to 'general_services' on unknown ids rather than
// throwing — the simulacrum specifically flagged that silent log-
// only fallback is undetectable, so the seeder layer additionally
// records a tenant_tickets row when the fallback path fires. Both
// surfaces are exercised: the validation here is the structural
// guard, the ticket is the operator-visible breadcrumb.

import type { Tenant, TenantId } from '../domain/types.js';
import { getVertical } from '../domain/vertical-catalog.js';
import { logger } from '../observability/logger.js';
import { withTenant } from './tenant-context.js';

const FALLBACK_VERTICAL_ID = 'general_services';

export class UnknownVerticalError extends Error {
  readonly attemptedId: string;
  constructor(attemptedId: string) {
    super(`unknown vertical id '${attemptedId}'`);
    this.name = 'UnknownVerticalError';
    this.attemptedId = attemptedId;
  }
}

export interface SetTenantVerticalResult {
  readonly tenant: Tenant;
  // The id we actually wrote. May differ from the requested id when
  // the requested id wasn't in the catalog and we fell back. Callers
  // (e.g. the onboarder hook) inspect this to decide whether to
  // record a fallback ticket.
  readonly writtenId: string;
  readonly fellBackFromUnknownId: string | null;
}

// Writes the tenant's vertical_id. Always succeeds with one of:
// (a) the requested id when it exists in the catalog, or (b) the
// FALLBACK id when it doesn't. The original (unknown) id is
// returned in fellBackFromUnknownId so the caller can ticket it.
//
// We deliberately do NOT throw on unknown ids — the simulacrum's
// note: throwing would mean the onboarder either (1) blocks step 2
// completion on a catalog-shape mismatch (bad UX) or (2) wraps in
// a try/catch the operator never sees (silent failure). The
// fall-back-with-receipt pattern keeps the operator moving while
// surfacing the gap to product.
export async function setTenantVertical(
  tenantId: TenantId,
  requestedId: string,
): Promise<SetTenantVerticalResult> {
  const known = getVertical(requestedId) !== undefined;
  const writtenId = known ? requestedId : FALLBACK_VERTICAL_ID;
  if (!known) {
    logger.warn(
      { tenantId, attemptedId: requestedId, fellBackTo: FALLBACK_VERTICAL_ID },
      'setTenantVertical: unknown vertical id; falling back to general_services',
    );
  }
  const tenant = await withTenant(tenantId, async (client) => {
    const result = await client.query<{
      id: string;
      name: string;
      status: 'pending' | 'active' | 'suspended' | 'archived';
      timezone: string;
      voice_mode: 'voicemail' | 'live';
      receptionist_voice_profile:
        | 'warm_professional'
        | 'direct_transactional'
        | 'boutique_personal'
        | 'formal_dispatch';
      hours_text: string;
      contact_email: string | null;
      contact_phone: string | null;
      vertical_id: string | null;
      provisioning_state: 'unprovisioned' | 'provisioning' | 'ready' | 'failed';
      billing_state: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled';
      security_state: 'healthy' | 'keys_missing' | 'suspended';
      created_at: Date;
      updated_at: Date;
    }>(
      `UPDATE tenants
          SET vertical_id = $2
        WHERE id = $1
        RETURNING id, name, status, timezone, voice_mode, receptionist_voice_profile,
                  hours_text, contact_email, contact_phone, vertical_id,
                  provisioning_state, billing_state, security_state,
                  created_at, updated_at`,
      [tenantId, writtenId],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`tenant ${tenantId} not found`);
    return {
      id: row.id as TenantId,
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
  });
  return {
    tenant,
    writtenId,
    fellBackFromUnknownId: known ? null : requestedId,
  };
}

// Strict variant for callers that genuinely want an error on unknown
// ids (e.g. the test suite verifying the catalog is the gate).
export function assertKnownVertical(verticalId: string): void {
  if (!getVertical(verticalId)) throw new UnknownVerticalError(verticalId);
}
