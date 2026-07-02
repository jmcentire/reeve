// Per-tenant module enablement persistence (factory plan Phase 5 / gap 7).
//
// The authoritative per-tenant catalog: which plugin/factory modules a tenant
// has installed and enabled. A plugin contribution applies for a tenant ONLY
// when isModuleEnabled(tenant, pluginId) is true; first-party contributions
// are all-tenant and never consult this table (see
// src/domain/contribution-origin.ts + src/plugins/tenant-scope.ts).
//
// Same shape as factory-submissions.ts / tickets.ts: every query runs inside
// withTenant so RLS isolates tenants (a tenant can never read another tenant's
// enablement row — integration-tested), and the owner-consent audit event is
// emitted on the SAME client via emitEventIn so the enablement fact and its
// audit evidence commit (or roll back) together in one transaction (SEQ10 —
// single authoritative owner mutated atomically with its audit).
//
// Module boundary: persistence/ imports only domain/ + pg (+ events /
// tenant-context here). No plugins/ import — the scoping RESOLVER lives in
// plugins/tenant-scope.ts and reads THIS module, not the reverse.

import type { TenantId } from '../domain/types.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';

export interface TenantModuleEnablement {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly installedAt: Date;
  readonly manifestDigest: string | null;
  readonly consentEventId: string | null;
  readonly updatedAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly plugin_id: string;
  readonly enabled: boolean;
  readonly installed_at: Date;
  readonly manifest_digest: string | null;
  readonly consent_event_id: string | null;
  readonly updated_at: Date;
}

const COLUMNS = `id, tenant_id, plugin_id, enabled, installed_at,
  manifest_digest, consent_event_id, updated_at`;

function rowToRecord(r: Row): TenantModuleEnablement {
  return {
    id: r.id,
    tenantId: r.tenant_id as TenantId,
    pluginId: r.plugin_id,
    enabled: r.enabled,
    installedAt: r.installed_at,
    manifestDigest: r.manifest_digest,
    consentEventId: r.consent_event_id,
    updatedAt: r.updated_at,
  };
}

export interface EnableModuleArgs {
  readonly pluginId: string;
  // sha256 of the manifest consented to, when known (marketplace UI, a
  // follow-up). Optional — the enablement + consent audit is authoritative
  // without it in this slice.
  readonly manifestDigest?: string | null;
  // The operator recording consent. Owner-gating of this call is enforced at
  // the (deferred) marketplace UI surface; the actor is captured here so the
  // consent event names who enabled the module.
  readonly actor: string;
}

// Enable (install) a module for a tenant. Upserts the (tenant, plugin) row to
// enabled=true and records an owner-consent event ATOMICALLY (same
// transaction) whose id is stored on the row as consent_event_id. Re-enabling
// an already-installed module refreshes consent + digest and re-emits the
// consent event (a fresh consent for the current manifest).
export async function enableModule(
  tenantId: TenantId,
  args: EnableModuleArgs,
): Promise<TenantModuleEnablement> {
  return withTenant(tenantId, async (client) => {
    // Emit consent FIRST so its id can be written onto the enablement row in
    // the same transaction — the fact and its audit evidence are inseparable.
    const consent = await emitEventIn(client, tenantId, {
      eventType: 'tenant_module_enabled',
      actor: args.actor,
      payload: {
        plugin_id: args.pluginId,
        ...(args.manifestDigest != null ? { manifest_digest: args.manifestDigest } : {}),
      },
    });
    const result = await client.query<Row>(
      `INSERT INTO tenant_module_enablement
          (tenant_id, plugin_id, enabled, manifest_digest, consent_event_id)
       VALUES ($1, $2, true, $3, $4)
       ON CONFLICT (tenant_id, plugin_id) DO UPDATE
          SET enabled = true,
              manifest_digest = COALESCE(EXCLUDED.manifest_digest, tenant_module_enablement.manifest_digest),
              consent_event_id = EXCLUDED.consent_event_id
       RETURNING ${COLUMNS}`,
      [tenantId, args.pluginId, args.manifestDigest ?? null, consent.id],
    );
    const row = result.rows[0];
    if (!row) throw new Error('enableModule: upsert returned no row');
    return rowToRecord(row);
  });
}

export interface DisableModuleArgs {
  readonly pluginId: string;
  readonly actor: string;
}

// Disable a module for a tenant. Upserts the (tenant, plugin) row to
// enabled=false (a disabled row still exists so the install/consent history is
// preserved) and records the disable event atomically. Resolution treats
// enabled=false and "no row" identically — both mean the module does NOT apply
// — but the row keeps the audit trail. Idempotent: disabling a
// never-installed module writes a disabled row + audit and is otherwise inert.
export async function disableModule(
  tenantId: TenantId,
  args: DisableModuleArgs,
): Promise<TenantModuleEnablement> {
  return withTenant(tenantId, async (client) => {
    const consent = await emitEventIn(client, tenantId, {
      eventType: 'tenant_module_disabled',
      actor: args.actor,
      payload: { plugin_id: args.pluginId },
    });
    const result = await client.query<Row>(
      `INSERT INTO tenant_module_enablement
          (tenant_id, plugin_id, enabled, consent_event_id)
       VALUES ($1, $2, false, $3)
       ON CONFLICT (tenant_id, plugin_id) DO UPDATE
          SET enabled = false,
              consent_event_id = EXCLUDED.consent_event_id
       RETURNING ${COLUMNS}`,
      [tenantId, args.pluginId, consent.id],
    );
    const row = result.rows[0];
    if (!row) throw new Error('disableModule: upsert returned no row');
    return rowToRecord(row);
  });
}

// Whether a specific module is currently enabled for a tenant. False when no
// row exists (never installed) OR the row is disabled — fail-closed for
// plugins. RLS scopes the read to the current tenant, so this can only ever
// answer for `tenantId`.
export async function isModuleEnabled(tenantId: TenantId, pluginId: string): Promise<boolean> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ enabled: boolean }>(
      'SELECT enabled FROM tenant_module_enablement WHERE plugin_id = $1',
      [pluginId],
    );
    return result.rows[0]?.enabled === true;
  });
}

// The plugin ids currently enabled for a tenant. The resolution hot path
// prefetches this once per review-queue list. RLS scopes to the tenant.
export async function listEnabledModules(tenantId: TenantId): Promise<readonly string[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ plugin_id: string }>(
      'SELECT plugin_id FROM tenant_module_enablement WHERE enabled = true ORDER BY plugin_id',
    );
    return result.rows.map((r) => r.plugin_id);
  });
}

// Full enablement rows for a tenant (enabled and disabled), for the catalog UI
// and tests. RLS scopes to the tenant.
export async function listModuleEnablement(
  tenantId: TenantId,
): Promise<readonly TenantModuleEnablement[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS} FROM tenant_module_enablement ORDER BY plugin_id`,
    );
    return result.rows.map(rowToRecord);
  });
}

// A single enablement row (enabled or disabled), or null when never installed.
export async function getModuleEnablement(
  tenantId: TenantId,
  pluginId: string,
): Promise<TenantModuleEnablement | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS} FROM tenant_module_enablement WHERE plugin_id = $1`,
      [pluginId],
    );
    const row = result.rows[0];
    return row ? rowToRecord(row) : null;
  });
}
