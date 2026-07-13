// Software-factory demo-substrate persistence (plan 06, Phase 3 —
// shared-demo-tenant path).
//
// Same shape as factory-submissions.ts / tenant-module-enablement.ts: every
// query runs inside withTenant so RLS isolates tenants (tenant_id is the OWNER
// that requested the demo), and every state mutation emits its audit event on
// the SAME client via emitEventIn so the row change and its audit row commit
// (or roll back) together in one transaction (SEQ10 — single authoritative
// owner mutated atomically with its audit evidence).
//
// SECURITY: token_hash (a sha256 of the signed magic-link token) is stored but
// NEVER surfaced on the FactoryDemoRecord — the record is what higher layers
// see, and it must not leak even the hash. The one place the hash is consulted
// is findActiveDemoByTokenHash, which takes an already-hashed Buffer (the
// hashing itself lives in the factory layer, src/factory/demo/link.ts, because
// persistence/ may not import factory/ and the token primitive is a factory
// concern).
//
// Module boundary: persistence/ imports only domain/ + pg (+ events /
// tenant-context here). No factory/ import (lower-layers-no-factory).

import type { PoolClient } from 'pg';
import type { TenantId } from '../domain/types.js';
import { tenantId as toTenantId } from '../domain/types.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';

export type FactoryDemoId = string & { readonly __brand: 'FactoryDemoId' };
export const factoryDemoId = (s: string): FactoryDemoId => s as FactoryDemoId;

export type FactoryDemoKind = 'shared_tenant' | 'isolated_machine';
export type FactoryDemoStatus = 'provisioning' | 'active' | 'torn_down' | 'failed';

// The demo as higher layers see it. token_hash is DELIBERATELY absent — the
// hash never leaves persistence.
export interface FactoryDemoRecord {
  readonly id: FactoryDemoId;
  // The OWNER tenant that requested the demo.
  readonly tenantId: TenantId;
  readonly submissionId: string;
  readonly pluginId: string;
  readonly demoKind: FactoryDemoKind;
  // The disposable demo tenant's id (shared_tenant path); null on the reserved
  // isolated_machine path before a machine is provisioned.
  readonly demoTenantRef: TenantId | null;
  readonly url: string | null;
  readonly expiresAt: Date;
  readonly status: FactoryDemoStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface FactoryDemoRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly submission_id: string;
  readonly plugin_id: string;
  readonly demo_kind: string;
  readonly demo_tenant_ref: string | null;
  readonly url: string | null;
  readonly expires_at: Date;
  readonly status: string;
  readonly created_at: Date;
  readonly updated_at: Date;
}

// token_hash is never selected into the record (hash-only, never surfaced).
const DEMO_COLUMNS = `id, tenant_id, submission_id, plugin_id, demo_kind,
  demo_tenant_ref, url, expires_at, status, created_at, updated_at`;

function rowToDemo(r: FactoryDemoRow): FactoryDemoRecord {
  return {
    id: factoryDemoId(r.id),
    tenantId: toTenantId(r.tenant_id),
    submissionId: r.submission_id,
    pluginId: r.plugin_id,
    demoKind: r.demo_kind as FactoryDemoKind,
    demoTenantRef: r.demo_tenant_ref === null ? null : toTenantId(r.demo_tenant_ref),
    url: r.url,
    expiresAt: r.expires_at,
    status: r.status as FactoryDemoStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Create.
// ---------------------------------------------------------------------------

export interface CreateDemoArgs {
  readonly submissionId: string;
  readonly pluginId: string;
  readonly demoTenantRef: TenantId;
  readonly url: string;
  // sha256 of the signed token (Buffer, 32 bytes). Stored as bytea; never
  // surfaced back out.
  readonly tokenHash: Buffer;
  readonly expiresAt: Date;
  readonly demoKind?: FactoryDemoKind;
  readonly status?: FactoryDemoStatus;
  readonly actor: string;
}

// INSERT the demo row (the durable idempotency anchor keyed on (owner tenant,
// submission)) + its provisioned audit event, atomically.
export async function createDemo(
  ownerTenantId: TenantId,
  args: CreateDemoArgs,
): Promise<FactoryDemoRecord> {
  return withTenant(ownerTenantId, async (client) => {
    const result = await client.query<FactoryDemoRow>(
      `INSERT INTO factory_demos (
          tenant_id, submission_id, plugin_id, demo_kind, demo_tenant_ref,
          url, token_hash, expires_at, status
       ) VALUES ($1, $2, $3, COALESCE($4, 'shared_tenant'), $5, $6, $7, $8, COALESCE($9, 'provisioning'))
       RETURNING ${DEMO_COLUMNS}`,
      [
        ownerTenantId,
        args.submissionId,
        args.pluginId,
        args.demoKind ?? null,
        args.demoTenantRef,
        args.url,
        args.tokenHash,
        args.expiresAt,
        args.status ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('createDemo: insert returned no row');
    const demo = rowToDemo(row);
    await emitEventIn(client, ownerTenantId, {
      eventType: 'factory_demo_provisioned',
      actor: args.actor,
      payload: {
        demoId: demo.id,
        submissionId: demo.submissionId,
        pluginId: demo.pluginId,
        demoKind: demo.demoKind,
        demoTenantRef: demo.demoTenantRef,
        status: demo.status,
      },
    });
    return demo;
  });
}

// ---------------------------------------------------------------------------
// Read.
// ---------------------------------------------------------------------------

export async function getDemo(
  ownerTenantId: TenantId,
  id: FactoryDemoId,
): Promise<FactoryDemoRecord | null> {
  return withTenant(ownerTenantId, async (client) => {
    const result = await client.query<FactoryDemoRow>(
      `SELECT ${DEMO_COLUMNS} FROM factory_demos WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToDemo(row) : null;
  });
}

// The authoritative idempotency lookup: at most one demo per (owner, submission)
// by the UNIQUE constraint. provisionDemo checks this FIRST and short-circuits.
export async function findDemoBySubmission(
  ownerTenantId: TenantId,
  submissionId: string,
): Promise<FactoryDemoRecord | null> {
  return withTenant(ownerTenantId, async (client) => {
    const result = await client.query<FactoryDemoRow>(
      `SELECT ${DEMO_COLUMNS} FROM factory_demos WHERE submission_id = $1`,
      [submissionId],
    );
    const row = result.rows[0];
    return row ? rowToDemo(row) : null;
  });
}

// Resolve an ACTIVE, UNEXPIRED demo by its token hash inside the owner's RLS
// context. The caller (src/factory/demo/link.ts) hashes the raw token first —
// persistence never sees the raw token, only its hash. Constant-time-ish: the
// stored value is a hash of a 256-bit secret, so the plain bytea equality is
// safe (mirrors magic_links redemption).
export async function findActiveDemoByTokenHash(
  ownerTenantId: TenantId,
  tokenHash: Buffer,
  now: Date,
): Promise<FactoryDemoRecord | null> {
  return withTenant(ownerTenantId, async (client) => {
    const result = await client.query<FactoryDemoRow>(
      `SELECT ${DEMO_COLUMNS} FROM factory_demos
        WHERE token_hash = $1 AND status = 'active' AND expires_at > $2`,
      [tokenHash, now],
    );
    const row = result.rows[0];
    return row ? rowToDemo(row) : null;
  });
}

// Every demo for this owner that is past its TTL and NOT yet torn down. The
// reaper scans this per owner tenant (iterating owners via listAllTenants) so
// no demo outlives its expires_at, even a crashed 'provisioning' one.
export async function listExpiredActiveDemos(
  ownerTenantId: TenantId,
  now: Date,
): Promise<readonly FactoryDemoRecord[]> {
  return withTenant(ownerTenantId, async (client) => {
    const result = await client.query<FactoryDemoRow>(
      `SELECT ${DEMO_COLUMNS} FROM factory_demos
        WHERE expires_at <= $1 AND status IN ('provisioning', 'active')
        ORDER BY expires_at ASC`,
      [now],
    );
    return result.rows.map(rowToDemo);
  });
}

// All demos for this owner (catalog / tests).
export async function listDemos(ownerTenantId: TenantId): Promise<readonly FactoryDemoRecord[]> {
  return withTenant(ownerTenantId, async (client) => {
    const result = await client.query<FactoryDemoRow>(
      `SELECT ${DEMO_COLUMNS} FROM factory_demos ORDER BY created_at DESC`,
    );
    return result.rows.map(rowToDemo);
  });
}

// ---------------------------------------------------------------------------
// Fresh-link mint (Phase 4 review surface).
// ---------------------------------------------------------------------------

export interface RefreshDemoLinkArgs {
  readonly url: string;
  // sha256 of the NEW signed token (32 bytes). Replaces the prior hash — only
  // one live link at a time; prior links stop resolving.
  readonly tokenHash: Buffer;
  readonly expiresAt: Date;
  readonly actor: string;
}

// Rotate a demo's signed link (Phase 4: the submitter mints a fresh, working
// link on the review surface to test the module before approving). Only an
// 'active' demo can be refreshed (a torn-down/failed demo has no live tenant);
// the prior token stops resolving. Atomic with its audit event (SEQ10).
export async function refreshDemoLink(
  ownerTenantId: TenantId,
  id: FactoryDemoId,
  args: RefreshDemoLinkArgs,
): Promise<FactoryDemoRecord | null> {
  return withTenant(ownerTenantId, async (client) => {
    const prior = await client.query<{ status: string }>(
      'SELECT status FROM factory_demos WHERE id = $1 FOR UPDATE',
      [id],
    );
    const priorRow = prior.rows[0];
    if (!priorRow) return null;
    if (priorRow.status !== 'active') return null;
    const result = await client.query<FactoryDemoRow>(
      `UPDATE factory_demos
          SET token_hash = $1, url = $2, expires_at = $3, updated_at = now()
        WHERE id = $4
        RETURNING ${DEMO_COLUMNS}`,
      [args.tokenHash, args.url, args.expiresAt, id],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`refreshDemoLink: demo ${id} vanished mid-transaction`);
    const demo = rowToDemo(row);
    await emitEventIn(client, ownerTenantId, {
      eventType: 'factory_demo_link_refreshed',
      actor: args.actor,
      payload: { demoId: demo.id, submissionId: demo.submissionId, expiresAt: demo.expiresAt },
    });
    return demo;
  });
}

// ---------------------------------------------------------------------------
// Status transition.
// ---------------------------------------------------------------------------

// Transition a demo's status, recording the true from→to transition in the
// append-only log atomically (SEQ10). Locks the row FOR UPDATE so the audit
// reflects a serialized transition.
export async function markDemoStatus(
  ownerTenantId: TenantId,
  id: FactoryDemoId,
  status: FactoryDemoStatus,
  actor: string,
): Promise<FactoryDemoRecord> {
  return withTenant(ownerTenantId, async (client) => {
    return markDemoStatusIn(client, ownerTenantId, id, status, actor);
  });
}

async function markDemoStatusIn(
  client: PoolClient,
  ownerTenantId: TenantId,
  id: FactoryDemoId,
  status: FactoryDemoStatus,
  actor: string,
): Promise<FactoryDemoRecord> {
  const prior = await client.query<{ status: string }>(
    'SELECT status FROM factory_demos WHERE id = $1 FOR UPDATE',
    [id],
  );
  const priorRow = prior.rows[0];
  if (!priorRow) {
    throw new Error(`markDemoStatus: demo ${id} not found in tenant ${ownerTenantId}`);
  }
  const result = await client.query<FactoryDemoRow>(
    `UPDATE factory_demos SET status = $1, updated_at = now()
      WHERE id = $2
      RETURNING ${DEMO_COLUMNS}`,
    [status, id],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`markDemoStatus: demo ${id} vanished mid-transaction`);
  const demo = rowToDemo(row);
  await emitEventIn(client, ownerTenantId, {
    eventType: 'factory_demo_status_changed',
    actor,
    payload: {
      demoId: demo.id,
      fromStatus: priorRow.status,
      toStatus: demo.status,
      demoTenantRef: demo.demoTenantRef,
    },
  });
  return demo;
}
