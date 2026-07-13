// Software-factory SPEC VERSION LINEAGE persistence (PRD-refinement +
// architecture-agreement loop; see src/factory/spec-version.ts for the pure
// digest + lineage logic this persists).
//
// One row per locked spec (PRD + agreed architecture). version is monotonic;
// parent_digest links each amendment to its predecessor; digest is the
// content-address a later generation run binds as the SoD manifest specDigest.
//
// Same shape as factory-submissions.ts: every query runs inside withTenant so
// RLS isolates tenants, and the write emits its audit event on the SAME client
// via emitEventIn so the row and its audit commit (or roll back) together
// (SEQ10). Rows are IMMUTABLE once written (append-only lineage; no UPDATE path).
//
// Module boundary: persistence/ imports only domain/ + pg (+ events /
// tenant-context). The PRD/architecture value-types come from
// domain/factory/types.ts, NOT src/factory/ (which persistence may not import).

import type { FactoryArchitectureDoc, FactoryPrdSummary } from '../domain/factory/types.js';
import type { TenantId } from '../domain/types.js';
import { emitEventIn } from './events.js';
import type { FactorySubmissionId } from './factory-submissions.js';
import { withTenant } from './tenant-context.js';

export interface FactorySpecVersionRecord {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly version: number;
  readonly digest: string;
  readonly parentDigest: string | null;
  readonly prd: FactoryPrdSummary;
  readonly architecture: FactoryArchitectureDoc;
  readonly lockedBy: string | null;
  readonly createdAt: Date;
}

interface FactorySpecVersionRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly submission_id: string;
  readonly version: number;
  readonly digest: string;
  readonly parent_digest: string | null;
  readonly prd: FactoryPrdSummary;
  readonly architecture: FactoryArchitectureDoc;
  readonly locked_by: string | null;
  readonly created_at: Date;
}

const SPEC_COLUMNS = `id, tenant_id, submission_id, version, digest,
  parent_digest, prd, architecture, locked_by, created_at`;

function rowToSpecVersion(r: FactorySpecVersionRow): FactorySpecVersionRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id as TenantId,
    submissionId: r.submission_id as FactorySubmissionId,
    version: r.version,
    digest: r.digest,
    parentDigest: r.parent_digest,
    prd: r.prd,
    architecture: r.architecture,
    lockedBy: r.locked_by,
    createdAt: r.created_at,
  };
}

export interface RecordSpecVersionArgs {
  readonly submissionId: FactorySubmissionId;
  readonly version: number;
  readonly digest: string;
  readonly parentDigest: string | null;
  readonly prd: FactoryPrdSummary;
  readonly architecture: FactoryArchitectureDoc;
  readonly lockedBy: string;
}

// Insert a locked spec version. The UNIQUE(tenant, submission, version) and
// UNIQUE(tenant, submission, digest) constraints are the concurrency + no-op
// guards: two simultaneous locks computing the same next version collide (one
// loses), and re-locking byte-identical content is rejected. Emits
// factory_spec_locked on the same client (atomic audit, SEQ10).
export async function recordSpecVersion(
  tenantId: TenantId,
  args: RecordSpecVersionArgs,
): Promise<FactorySpecVersionRecord> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactorySpecVersionRow>(
      `INSERT INTO factory_spec_versions
          (tenant_id, submission_id, version, digest, parent_digest,
           prd, architecture, locked_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       RETURNING ${SPEC_COLUMNS}`,
      [
        tenantId,
        args.submissionId,
        args.version,
        args.digest,
        args.parentDigest,
        JSON.stringify(args.prd),
        JSON.stringify(args.architecture),
        args.lockedBy,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('recordSpecVersion: insert returned no row');
    const record = rowToSpecVersion(row);
    await emitEventIn(client, tenantId, {
      eventType: 'factory_spec_locked',
      actor: args.lockedBy,
      payload: {
        submissionId: record.submissionId,
        version: record.version,
        digest: record.digest,
        parentDigest: record.parentDigest,
      },
    });
    return record;
  });
}

// The HEAD of the lineage (highest version) for a submission, or null when no
// spec has been locked yet. The orchestration reads this to mint the next
// version; a generation run reads its `digest` as the SoD manifest specDigest.
export async function getLatestSpecVersion(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<FactorySpecVersionRecord | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactorySpecVersionRow>(
      `SELECT ${SPEC_COLUMNS} FROM factory_spec_versions
        WHERE submission_id = $1
        ORDER BY version DESC
        LIMIT 1`,
      [submissionId],
    );
    const row = result.rows[0];
    return row ? rowToSpecVersion(row) : null;
  });
}

// The full lineage (v1 → head), oldest first — for the surface's version
// history and the lineage-integrity tests.
export async function listSpecVersions(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<readonly FactorySpecVersionRecord[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<FactorySpecVersionRow>(
      `SELECT ${SPEC_COLUMNS} FROM factory_spec_versions
        WHERE submission_id = $1
        ORDER BY version ASC`,
      [submissionId],
    );
    return result.rows.map(rowToSpecVersion);
  });
}
