// Generic import-tracking ledger. Records the mapping from
// (source, external_type, external_id) → (internal_type, internal_id)
// and prevents re-imports. Used by every import path (QBO, Stripe,
// CSV) so the same primitive covers all of them.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export type ImportSource = 'qbo' | 'stripe' | 'csv';
export type ExternalType = 'customer' | 'invoice' | 'invoice_line' | 'item';
export type InternalType = 'customer' | 'booking' | 'service';

export interface ImportedRecord {
  readonly tenantId: TenantId;
  readonly source: ImportSource;
  readonly externalType: ExternalType;
  readonly externalId: string;
  readonly internalType: InternalType;
  readonly internalId: string;
  readonly importedAt: Date;
  readonly raw: Readonly<Record<string, unknown>> | null;
}

interface Row {
  readonly tenant_id: string;
  readonly source: ImportSource;
  readonly external_type: ExternalType;
  readonly external_id: string;
  readonly internal_type: InternalType;
  readonly internal_id: string;
  readonly imported_at: Date;
  readonly raw: Record<string, unknown> | null;
}

function rowToRecord(row: Row): ImportedRecord {
  return {
    tenantId: row.tenant_id as TenantId,
    source: row.source,
    externalType: row.external_type,
    externalId: row.external_id,
    internalType: row.internal_type,
    internalId: row.internal_id,
    importedAt: row.imported_at,
    raw: row.raw,
  };
}

export interface RecordImportArgs {
  readonly source: ImportSource;
  readonly externalType: ExternalType;
  readonly externalId: string;
  readonly internalType: InternalType;
  readonly internalId: string;
  readonly raw?: Readonly<Record<string, unknown>> | null;
}

// Records an import. ON CONFLICT DO NOTHING — re-recording the same
// (source, external_type, external_id) is a no-op, leaving the
// existing internal_id intact. Returns the row that lives in the
// table after the call (existing or newly inserted).
export async function recordImport(
  tenantId: TenantId,
  args: RecordImportArgs,
): Promise<ImportedRecord> {
  return withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO imported_external_records
          (tenant_id, source, external_type, external_id, internal_type, internal_id, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, source, external_type, external_id) DO NOTHING`,
      [
        tenantId,
        args.source,
        args.externalType,
        args.externalId,
        args.internalType,
        args.internalId,
        args.raw ?? null,
      ],
    );
    const result = await client.query<Row>(
      `SELECT tenant_id, source, external_type, external_id, internal_type,
              internal_id, imported_at, raw
         FROM imported_external_records
        WHERE source = $1 AND external_type = $2 AND external_id = $3`,
      [args.source, args.externalType, args.externalId],
    );
    const row = result.rows[0];
    if (!row) throw new Error('recordImport: insert succeeded but row missing');
    return rowToRecord(row);
  });
}

export async function findImportedRecord(
  tenantId: TenantId,
  source: ImportSource,
  externalType: ExternalType,
  externalId: string,
): Promise<ImportedRecord | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT tenant_id, source, external_type, external_id, internal_type,
              internal_id, imported_at, raw
         FROM imported_external_records
        WHERE source = $1 AND external_type = $2 AND external_id = $3`,
      [source, externalType, externalId],
    );
    const row = result.rows[0];
    return row ? rowToRecord(row) : null;
  });
}

export async function listImportedRecordsByInternal(
  tenantId: TenantId,
  internalType: InternalType,
  internalId: string,
): Promise<readonly ImportedRecord[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT tenant_id, source, external_type, external_id, internal_type,
              internal_id, imported_at, raw
         FROM imported_external_records
        WHERE internal_type = $1 AND internal_id = $2
        ORDER BY imported_at DESC`,
      [internalType, internalId],
    );
    return result.rows.map(rowToRecord);
  });
}
