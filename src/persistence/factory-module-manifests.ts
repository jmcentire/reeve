// Software-factory Phase 4 — SoD manifest REVISION CHAIN persistence
// (plan 06, Phase 4 item 2; gap register 436f78136a9e "manifest ... not
// hash-chained").
//
// The append-only revision chain behind the merge gate: revision 0 is the
// genesis manifest (generated + verified, no approvers), and each recorded
// human approval appends a revision that references the prior revision's digest
// (the hash-chain — see src/factory/evidence-manifest.ts appendApprovalToManifest).
// The stored `manifest` JSONB is EXACTLY the object src/factory/merge-gate.ts
// re-digests + re-verifies at merge time, so an approval is content-bound to the
// precise artifact it reviewed.
//
// Same shape as factory-submissions.ts: every query runs inside withTenant so
// RLS isolates tenants, and every write emits its audit event on the SAME client
// via emitEventIn so the row and its audit commit (or roll back) together
// (SEQ10). Rows are IMMUTABLE once written (append-only chain; no UPDATE path).
//
// Module boundary: persistence/ imports only domain/ + pg (+ events /
// tenant-context). FactorySodManifest lives in src/factory/ which persistence
// may NOT runtime-import (lower-layers-no-factory); it is imported TYPE-ONLY
// (compile-erased, permitted by .dependency-cruiser.cjs). The manifest is stored
// + read back as opaque JSONB typed by that type; the FACTORY layer (which may
// import evidence-manifest) re-validates the digest.

import type { TenantId } from '../domain/types.js';
import type { FactorySodManifest } from '../factory/evidence-manifest.js';
import { emitEventIn } from './events.js';
import type { FactorySubmissionId } from './factory-submissions.js';
import { withTenant } from './tenant-context.js';

export type FactoryManifestRevisionKind = 'genesis' | 'approval';

export interface FactoryModuleManifestRecord {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly moduleId: string;
  readonly revision: number;
  readonly kind: FactoryManifestRevisionKind;
  readonly digest: string;
  readonly previousDigest: string | null;
  readonly approverIdentity: string | null;
  readonly approverHumanId: string | null;
  // The full FactorySodManifest at this revision (opaque JSONB, typed).
  readonly manifest: FactorySodManifest;
  readonly createdAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly submission_id: string;
  readonly module_id: string;
  readonly revision: number;
  readonly kind: string;
  readonly digest: string;
  readonly previous_digest: string | null;
  readonly approver_identity: string | null;
  readonly approver_human_id: string | null;
  readonly manifest: FactorySodManifest;
  readonly created_at: Date;
}

const COLUMNS = `id, tenant_id, submission_id, module_id, revision, kind, digest,
  previous_digest, approver_identity, approver_human_id, manifest, created_at`;

function rowToRecord(r: Row): FactoryModuleManifestRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id as TenantId,
    submissionId: r.submission_id as FactorySubmissionId,
    moduleId: r.module_id,
    revision: r.revision,
    kind: r.kind as FactoryManifestRevisionKind,
    digest: r.digest,
    previousDigest: r.previous_digest,
    approverIdentity: r.approver_identity,
    approverHumanId: r.approver_human_id,
    manifest: r.manifest,
    createdAt: r.created_at,
  };
}

export interface RecordGenesisManifestArgs {
  readonly submissionId: FactorySubmissionId;
  readonly moduleId: string;
  // The genesis manifest (revision 0, previousDigest null) + its digest,
  // computed by the factory layer.
  readonly manifest: FactorySodManifest;
  readonly digest: string;
  readonly actor: string;
}

// Insert the genesis manifest (revision 0). One genesis per submission — the
// UNIQUE(tenant, submission, revision) constraint rejects a second revision 0.
export async function recordGenesisManifest(
  tenantId: TenantId,
  args: RecordGenesisManifestArgs,
): Promise<FactoryModuleManifestRecord> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO factory_module_manifests (
          tenant_id, submission_id, module_id, revision, kind, digest,
          previous_digest, approver_identity, approver_human_id, manifest
       ) VALUES ($1, $2, $3, $4, 'genesis', $5, $6, NULL, NULL, $7::jsonb)
       RETURNING ${COLUMNS}`,
      [
        tenantId,
        args.submissionId,
        args.moduleId,
        args.manifest.revision,
        args.digest,
        args.manifest.previousDigest,
        JSON.stringify(args.manifest),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('recordGenesisManifest: insert returned no row');
    const record = rowToRecord(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_manifest_recorded',
      actor: args.actor,
      payload: {
        submissionId: record.submissionId,
        moduleId: record.moduleId,
        revision: record.revision,
        kind: record.kind,
        digest: record.digest,
      },
    });
    return record;
  });
}

export interface RecordApprovalRevisionArgs {
  readonly submissionId: FactorySubmissionId;
  readonly moduleId: string;
  // The new revision manifest (appendApprovalToManifest output) + its digest.
  readonly manifest: FactorySodManifest;
  readonly digest: string;
  // The identity the approver approved as + the enrolled human it resolved to.
  readonly approverIdentity: string;
  readonly approverHumanId: string;
  readonly actor: string;
}

// Append an approval revision. The UNIQUE(tenant, submission, revision)
// constraint is the concurrency guard: two simultaneous approvals computing the
// same next revision collide and one loses (fail-closed — no silent duplicate).
export async function recordApprovalRevision(
  tenantId: TenantId,
  args: RecordApprovalRevisionArgs,
): Promise<FactoryModuleManifestRecord> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO factory_module_manifests (
          tenant_id, submission_id, module_id, revision, kind, digest,
          previous_digest, approver_identity, approver_human_id, manifest
       ) VALUES ($1, $2, $3, $4, 'approval', $5, $6, $7, $8, $9::jsonb)
       RETURNING ${COLUMNS}`,
      [
        tenantId,
        args.submissionId,
        args.moduleId,
        args.manifest.revision,
        args.digest,
        args.manifest.previousDigest,
        args.approverIdentity,
        args.approverHumanId,
        JSON.stringify(args.manifest),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('recordApprovalRevision: insert returned no row');
    const record = rowToRecord(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_manifest_recorded',
      actor: args.actor,
      payload: {
        submissionId: record.submissionId,
        moduleId: record.moduleId,
        revision: record.revision,
        kind: record.kind,
        digest: record.digest,
        previousDigest: record.previousDigest,
        approverHumanId: record.approverHumanId,
      },
    });
    return record;
  });
}

// The HEAD of the chain (highest revision) for a submission, or null when no
// manifest has been recorded (the module has not been generated + verified).
export async function getLatestManifest(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<FactoryModuleManifestRecord | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS} FROM factory_module_manifests
        WHERE submission_id = $1
        ORDER BY revision DESC
        LIMIT 1`,
      [submissionId],
    );
    const row = result.rows[0];
    return row ? rowToRecord(row) : null;
  });
}

// The full revision chain (genesis → head), oldest first — for the merge audit
// and the chain-integrity tests.
export async function listManifestRevisions(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<readonly FactoryModuleManifestRecord[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS} FROM factory_module_manifests
        WHERE submission_id = $1
        ORDER BY revision ASC`,
      [submissionId],
    );
    return result.rows.map(rowToRecord);
  });
}
