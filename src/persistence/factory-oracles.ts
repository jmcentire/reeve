// Software-factory SPEC-FROZEN ORACLE persistence (plan 06 Phase 2;
// SOFTWARE-FACTORY.md §"the gate keys on oracle adequacy, not blast radius").
//
// One row per frozen oracle: the spec-derived acceptance checks + surface
// inventory + adequacy verdict, content-addressed by oracle_digest and bound to
// the spec_digest it was frozen from. The oracle is frozen BEFORE code and is
// the durable artifact the merge gate later re-derives adequacy from.
//
// Same shape as factory-submissions.ts / factory-module-manifests.ts: every
// query runs inside withTenant so RLS isolates tenants, and the write emits its
// audit event on the SAME client via emitEventIn so the row and its audit commit
// (or roll back) together (SEQ10). Rows are IMMUTABLE once written (append-only;
// no UPDATE path) — a frozen oracle is an audit record, not mutable state.
//
// Module boundary: persistence/ imports only domain/ + pg (+ events /
// tenant-context). FactoryOracle lives in src/factory/ which persistence may
// NOT runtime-import (lower-layers-no-factory); it is imported TYPE-ONLY
// (compile-erased, permitted by .dependency-cruiser.cjs) exactly like
// factory-module-manifests.ts imports FactorySodManifest. The oracle is stored +
// read back as opaque JSONB typed by that type; the FACTORY layer (which may
// import oracle.ts) re-validates the digest + re-measures adequacy.

import type { TenantId } from '../domain/types.js';
import type { FactoryOracle } from '../factory/oracle.js';
import { emitEventIn } from './events.js';
import type { FactorySubmissionId } from './factory-submissions.js';
import { withTenant } from './tenant-context.js';

export interface FactoryOracleRecord {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly specDigest: string;
  readonly oracleDigest: string;
  readonly adequate: boolean;
  readonly totalSurfaces: number;
  readonly coveredSurfaces: number;
  readonly uncoveredSurfaces: readonly string[];
  // The full frozen oracle (opaque JSONB, typed).
  readonly oracle: FactoryOracle;
  readonly createdAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly submission_id: string;
  readonly spec_digest: string;
  readonly oracle_digest: string;
  readonly adequate: boolean;
  readonly total_surfaces: number;
  readonly covered_surfaces: number;
  readonly uncovered_surfaces: readonly string[];
  readonly oracle: FactoryOracle;
  readonly created_at: Date;
}

const COLUMNS = `id, tenant_id, submission_id, spec_digest, oracle_digest,
  adequate, total_surfaces, covered_surfaces, uncovered_surfaces, oracle,
  created_at`;

function rowToRecord(r: Row): FactoryOracleRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id as TenantId,
    submissionId: r.submission_id as FactorySubmissionId,
    specDigest: r.spec_digest,
    oracleDigest: r.oracle_digest,
    adequate: r.adequate,
    totalSurfaces: r.total_surfaces,
    coveredSurfaces: r.covered_surfaces,
    uncoveredSurfaces: r.uncovered_surfaces,
    oracle: r.oracle,
    createdAt: r.created_at,
  };
}

export interface RecordOracleArgs {
  readonly submissionId: FactorySubmissionId;
  readonly specDigest: string;
  readonly oracleDigest: string;
  readonly adequate: boolean;
  readonly totalSurfaces: number;
  readonly coveredSurfaces: number;
  readonly uncoveredSurfaces: readonly string[];
  readonly oracle: FactoryOracle;
  readonly actor: string;
}

// Insert a frozen oracle. IDEMPOTENT on (tenant, submission, spec_digest): the
// UNIQUE constraint + ON CONFLICT DO NOTHING means re-freezing the SAME signed
// spec returns the existing row (the content-address does not change), never a
// duplicate. Emits factory_oracle_frozen on the same client (atomic audit).
export async function recordOracle(
  tenantId: TenantId,
  args: RecordOracleArgs,
): Promise<FactoryOracleRecord> {
  return withTenant(tenantId, async (client) => {
    const inserted = await client.query<Row>(
      `INSERT INTO factory_oracles (
          tenant_id, submission_id, spec_digest, oracle_digest, adequate,
          total_surfaces, covered_surfaces, uncovered_surfaces, oracle
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
       ON CONFLICT (tenant_id, submission_id, spec_digest) DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        tenantId,
        args.submissionId,
        args.specDigest,
        args.oracleDigest,
        args.adequate,
        args.totalSurfaces,
        args.coveredSurfaces,
        JSON.stringify(args.uncoveredSurfaces),
        JSON.stringify(args.oracle),
      ],
    );
    const row = inserted.rows[0];
    if (row) {
      const record = rowToRecord(row);
      await emitEventIn(client, tenantId, {
        eventType: 'factory_oracle_frozen',
        actor: args.actor,
        payload: {
          submissionId: record.submissionId,
          specDigest: record.specDigest,
          oracleDigest: record.oracleDigest,
          adequate: record.adequate,
          totalSurfaces: record.totalSurfaces,
          coveredSurfaces: record.coveredSurfaces,
        },
      });
      return record;
    }
    // Conflict: the oracle for this spec digest was already frozen. Read it back
    // (idempotent freeze — no duplicate row, no second audit event).
    const existing = await client.query<Row>(
      `SELECT ${COLUMNS} FROM factory_oracles
        WHERE submission_id = $1 AND spec_digest = $2`,
      [args.submissionId, args.specDigest],
    );
    const existingRow = existing.rows[0];
    if (!existingRow) {
      throw new Error('recordOracle: conflict but no existing row found');
    }
    return rowToRecord(existingRow);
  });
}

// The most-recently-frozen oracle for a submission, or null when none exists.
export async function getLatestOracle(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<FactoryOracleRecord | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS} FROM factory_oracles
        WHERE submission_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [submissionId],
    );
    const row = result.rows[0];
    return row ? rowToRecord(row) : null;
  });
}

// The oracle frozen from a specific spec version (by digest), or null. The merge
// gate reads THIS — the oracle bound to the exact spec the module was built
// against — rather than merely the latest.
export async function getOracleBySpecDigest(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
  specDigest: string,
): Promise<FactoryOracleRecord | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${COLUMNS} FROM factory_oracles
        WHERE submission_id = $1 AND spec_digest = $2`,
      [submissionId, specDigest],
    );
    const row = result.rows[0];
    return row ? rowToRecord(row) : null;
  });
}
