// Tenant lifecycle persistence — idempotent, AUDITED transitions for the four
// orthogonal lifecycle dimensions (status + the three SaaS state machines).
//
// Every transition:
//   - reads the CURRENT value under tenant context (RLS-protected),
//   - validates the requested transition against the legal-transition graph
//     (domain/tenant-lifecycle.ts) — throws IllegalLifecycleTransitionError
//     on an illegal edge,
//   - is IDEMPOTENT: a self-transition (X → X) is a no-op that emits NO event
//     and returns the unchanged tenant (re-apply safe),
//   - on a real change, writes the new value AND appends an audit event to the
//     append-only log IN THE SAME TRANSACTION (emitEventIn), so the state
//     change and its receipt are atomic.
//
// Authority is NOT enforced here — it lives one layer up in the provisioning
// service (jobs/provisioning-service.ts), which authorizes the actor before
// calling these. (Persistence may not import agents/hypervisor; the authority
// model is pure domain logic the service composes.) These functions take an
// explicit `actor` string purely for the audit trail.

import {
  assertLegalBillingTransition,
  assertLegalProvisioningTransition,
  assertLegalSecurityTransition,
  assertLegalStatusTransition,
} from '../domain/tenant-lifecycle.js';
import type {
  BillingState,
  ProvisioningState,
  SecurityState,
  Tenant,
  TenantId,
  TenantStatus,
} from '../domain/types.js';
import { tenantId as toTenantId } from '../domain/types.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';

// Event types for the four lifecycle dimensions. Distinct so the audit
// trail + any downstream projection can filter by dimension.
export const TENANT_STATUS_CHANGED_EVENT = 'tenant_status_changed';
export const TENANT_PROVISIONING_STATE_CHANGED_EVENT = 'tenant_provisioning_state_changed';
export const TENANT_BILLING_STATE_CHANGED_EVENT = 'tenant_billing_state_changed';
export const TENANT_SECURITY_STATE_CHANGED_EVENT = 'tenant_security_state_changed';

// Full row shape mirrors persistence/tenants.ts so a transition returns the
// updated Tenant. Kept in sync with TENANT_COLS there.
interface TenantRow {
  readonly id: string;
  readonly name: string;
  readonly status: TenantStatus;
  readonly timezone: string;
  readonly voice_mode: Tenant['voiceMode'];
  readonly receptionist_voice_profile: Tenant['receptionistVoiceProfile'];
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

// Thrown when a transition targets a tenant that does not exist (or is not
// visible under the current tenant context).
export class TenantNotFoundError extends Error {
  constructor(readonly tenantId: TenantId) {
    super(`tenant ${tenantId} not found`);
    this.name = 'TenantNotFoundError';
  }
}

export interface TransitionMeta {
  // Who initiated the transition; recorded as the event actor.
  readonly actor: string;
  readonly reason?: string;
  readonly correlationId?: string | null;
}

export interface TransitionResult {
  readonly tenant: Tenant;
  // True when this call actually changed the value (a non-self transition).
  // False for an idempotent re-apply (no event was emitted).
  readonly changed: boolean;
}

type PgClient = Parameters<Parameters<typeof withTenant>[1]>[0];

// Shared transition core. Locks the tenant row FOR UPDATE inside the txn,
// validates the legal edge via the injected assertion, and — only on a real
// change — UPDATEs the column and emits the audit event atomically.
async function transitionDimensionIn(
  client: PgClient,
  args: {
    readonly tenantId: TenantId;
    readonly column: 'status' | 'provisioning_state' | 'billing_state' | 'security_state';
    readonly eventType: string;
    readonly to: string;
    readonly assertLegal: (from: string, to: string) => void;
    readonly meta: TransitionMeta;
  },
): Promise<TransitionResult> {
  const { tenantId, column, eventType, to, assertLegal, meta } = args;
  // SELECT ... FOR UPDATE so a concurrent transition serializes behind us
  // (the read-validate-write is one atomic step per tenant).
  const current = await client.query<TenantRow>(
    `SELECT ${TENANT_COLS} FROM tenants WHERE id = $1 FOR UPDATE`,
    [tenantId],
  );
  const currentRow = current.rows[0];
  if (!currentRow) throw new TenantNotFoundError(tenantId);

  const from = String((currentRow as unknown as Record<string, unknown>)[column]);
  // Validate FIRST so an illegal transition throws even when from === to is
  // false; the domain assertion treats from === to as legal (idempotent).
  assertLegal(from, to);

  // Idempotent re-apply: no change, no event.
  if (from === to) {
    return { tenant: rowToTenant(currentRow), changed: false };
  }

  const updated = await client.query<TenantRow>(
    `UPDATE tenants SET ${column} = $2 WHERE id = $1 RETURNING ${TENANT_COLS}`,
    [tenantId, to],
  );
  const updatedRow = updated.rows[0];
  if (!updatedRow) throw new TenantNotFoundError(tenantId);

  await emitEventIn(client, tenantId, {
    eventType,
    actor: meta.actor,
    correlationId: meta.correlationId ?? null,
    payload: {
      dimension: column,
      from,
      to,
      ...(meta.reason !== undefined ? { reason: meta.reason } : {}),
    },
  });

  return { tenant: rowToTenant(updatedRow), changed: true };
}

// Public transaction-scoped helper for system workflows that need the
// billing transition to commit atomically with another write in the SAME
// tenant transaction (for example, Stripe webhook dedup ledger + state
// transition). The caller must already be inside withTenant(tenantId).
export async function transitionBillingStateIn(
  client: PgClient,
  tenantId: TenantId,
  to: BillingState,
  meta: TransitionMeta,
): Promise<TransitionResult> {
  return transitionDimensionIn(client, {
    tenantId,
    column: 'billing_state',
    eventType: TENANT_BILLING_STATE_CHANGED_EVENT,
    to,
    assertLegal: (from, t) => assertLegalBillingTransition(from as BillingState, t as BillingState),
    meta,
  });
}

async function transitionDimension(args: {
  readonly tenantId: TenantId;
  readonly column: 'status' | 'provisioning_state' | 'billing_state' | 'security_state';
  readonly eventType: string;
  readonly to: string;
  readonly assertLegal: (from: string, to: string) => void;
  readonly meta: TransitionMeta;
}): Promise<TransitionResult> {
  return withTenant(args.tenantId, async (client) => transitionDimensionIn(client, args));
}

export async function transitionStatus(
  tenantId: TenantId,
  to: TenantStatus,
  meta: TransitionMeta,
): Promise<TransitionResult> {
  return transitionDimension({
    tenantId,
    column: 'status',
    eventType: TENANT_STATUS_CHANGED_EVENT,
    to,
    assertLegal: (from, t) => assertLegalStatusTransition(from as TenantStatus, t as TenantStatus),
    meta,
  });
}

export async function transitionProvisioningState(
  tenantId: TenantId,
  to: ProvisioningState,
  meta: TransitionMeta,
): Promise<TransitionResult> {
  return transitionDimension({
    tenantId,
    column: 'provisioning_state',
    eventType: TENANT_PROVISIONING_STATE_CHANGED_EVENT,
    to,
    assertLegal: (from, t) =>
      assertLegalProvisioningTransition(from as ProvisioningState, t as ProvisioningState),
    meta,
  });
}

export async function transitionBillingState(
  tenantId: TenantId,
  to: BillingState,
  meta: TransitionMeta,
): Promise<TransitionResult> {
  return transitionDimension({
    tenantId,
    column: 'billing_state',
    eventType: TENANT_BILLING_STATE_CHANGED_EVENT,
    to,
    assertLegal: (from, t) => assertLegalBillingTransition(from as BillingState, t as BillingState),
    meta,
  });
}

export async function transitionSecurityState(
  tenantId: TenantId,
  to: SecurityState,
  meta: TransitionMeta,
): Promise<TransitionResult> {
  return transitionDimension({
    tenantId,
    column: 'security_state',
    eventType: TENANT_SECURITY_STATE_CHANGED_EVENT,
    to,
    assertLegal: (from, t) =>
      assertLegalSecurityTransition(from as SecurityState, t as SecurityState),
    meta,
  });
}
