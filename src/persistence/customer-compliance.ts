// Customer-level compliance flows.
//
//   exportCustomerData — gather everything reeve has about one
//     customer (and any merged aliases) into a JSON document. The
//     operator hands this to the customer on a SAR (subject access
//     request).
//   deleteCustomerData — delete the customer and everything tied to
//     them: messages, conversations, voice_calls, recordings,
//     bookings, invoices, payments, customer_phones, customer_emails,
//     customer_addresses. External-import metadata (external_invoices,
//     external_payments) is anonymized (customer_id → NULL); the
//     historical line items themselves stay because they double as
//     tax records the operator may need post-deletion. Actions are
//     anonymized for the same reason (audit chain). The events table
//     is untouched in v0; events payload anonymization lands later.
//
// Both functions follow the customers.merged_into_id chain so an
// operator who runs delete on one alias of the same person reaches
// the canonical row + every other alias in one call. This is the
// reason customers.merged_into_id exists in the schema (Sprint 1) —
// the compliance gateway is its first real consumer.

import type { CustomerId, TenantId } from '../domain/types.js';
import { customerId as toCustomerId } from '../domain/types.js';
import type { ObjectStorage } from '../storage/r2.js';
import { withTenant } from './tenant-context.js';

// ---------- Cascade resolution ----------

// Resolve every customer id that is "the same person" as the input:
// the canonical (root, status != 'merged') and every alias whose
// merged_into_id chain ends at the canonical. Returns null if the
// input id doesn't exist (RLS-isolated lookup).
export async function findCustomerCascade(
  tenantId: TenantId,
  startId: CustomerId,
): Promise<readonly CustomerId[] | null> {
  return withTenant(tenantId, async (client) => {
    // Walk merged_into_id up to the canonical row. v0 keeps the chain
    // short by convention (operators merge aliases, not chains of
    // aliases) — but a recursive CTE is cheap insurance.
    const canonicalResult = await client.query<{ id: string }>(
      `WITH RECURSIVE walk AS (
         SELECT id, merged_into_id
           FROM customers WHERE id = $1
         UNION ALL
         SELECT c.id, c.merged_into_id
           FROM customers c
           JOIN walk w ON w.merged_into_id = c.id
       )
       SELECT id FROM walk WHERE merged_into_id IS NULL LIMIT 1`,
      [startId],
    );
    const canonicalId = canonicalResult.rows[0]?.id;
    if (!canonicalId) return null;

    // Now find every customer that points at the canonical, transitively.
    const aliasResult = await client.query<{ id: string }>(
      `WITH RECURSIVE descend AS (
         SELECT id FROM customers WHERE id = $1
         UNION ALL
         SELECT c.id FROM customers c
           JOIN descend d ON c.merged_into_id = d.id
       )
       SELECT id FROM descend`,
      [canonicalId],
    );
    return aliasResult.rows.map((r) => toCustomerId(r.id));
  });
}

// ---------- Export ----------

export interface CustomerExport {
  readonly tenantId: TenantId;
  readonly canonicalCustomerId: CustomerId;
  readonly aliasCustomerIds: readonly CustomerId[];
  readonly exportedAt: string;
  readonly customers: readonly Record<string, unknown>[];
  readonly emails: readonly Record<string, unknown>[];
  readonly phones: readonly Record<string, unknown>[];
  readonly addresses: readonly Record<string, unknown>[];
  readonly conversations: readonly Record<string, unknown>[];
  readonly messages: readonly Record<string, unknown>[];
  readonly bookings: readonly Record<string, unknown>[];
  readonly invoices: readonly Record<string, unknown>[];
  readonly payments: readonly Record<string, unknown>[];
  readonly externalInvoices: readonly Record<string, unknown>[];
  readonly externalPayments: readonly Record<string, unknown>[];
  readonly voiceCalls: readonly Record<string, unknown>[];
  readonly recordings: readonly RecordingExport[];
  readonly actions: readonly Record<string, unknown>[];
}

export interface RecordingExport {
  readonly objectKey: string;
  readonly signedUrl: string;
}

export interface ExportCustomerArgs {
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly storage: ObjectStorage;
  readonly signedUrlTtlSeconds?: number;
}

export async function exportCustomerData(args: ExportCustomerArgs): Promise<CustomerExport | null> {
  const ids = await findCustomerCascade(args.tenantId, args.customerId);
  if (!ids || ids.length === 0) return null;

  const dump = await withTenant(args.tenantId, async (client) => {
    const select = async (sql: string) =>
      (await client.query<Record<string, unknown>>(sql, [ids])).rows;
    return {
      customers: await select('SELECT * FROM customers WHERE id = ANY($1)'),
      emails: await select('SELECT * FROM customer_emails WHERE customer_id = ANY($1)'),
      phones: await select('SELECT * FROM customer_phones WHERE customer_id = ANY($1)'),
      addresses: await select('SELECT * FROM customer_addresses WHERE customer_id = ANY($1)'),
      conversations: await select('SELECT * FROM conversations WHERE customer_id = ANY($1)'),
      messages: await select('SELECT * FROM messages WHERE customer_id = ANY($1)'),
      bookings: await select('SELECT * FROM bookings WHERE customer_id = ANY($1)'),
      invoices: await select('SELECT * FROM invoices WHERE customer_id = ANY($1)'),
      payments: await select('SELECT * FROM payments WHERE customer_id = ANY($1)'),
      externalInvoices: await select('SELECT * FROM external_invoices WHERE customer_id = ANY($1)'),
      externalPayments: await select(
        'SELECT * FROM external_payments WHERE customer_id = ANY($1) AND valid_until IS NULL',
      ),
      voiceCalls: await select('SELECT * FROM voice_calls WHERE customer_id = ANY($1)'),
      actions: await select('SELECT * FROM actions WHERE customer_id = ANY($1)'),
    };
  });

  // Recordings: enumerate per customer prefix and produce a signed URL
  // per object so the SAR response can hand the customer a list they
  // can play back.
  const recordings: RecordingExport[] = [];
  for (const id of ids) {
    const keys = await args.storage.listRecordingsForCustomer({
      tenantId: args.tenantId,
      customerId: id,
    });
    for (const key of keys) {
      const callId = parseCallIdFromKey(key);
      const ext = parseExtensionFromKey(key);
      if (!callId || !ext) continue;
      const url = await args.storage.getRecordingSignedUrl({
        tenantId: args.tenantId,
        customerId: id,
        callId,
        extension: ext,
        ...(args.signedUrlTtlSeconds !== undefined ? { ttlSeconds: args.signedUrlTtlSeconds } : {}),
      });
      recordings.push({ objectKey: key, signedUrl: url });
    }
  }

  // Canonical id is the one whose merged_into_id is null among the
  // returned set. By construction findCustomerCascade picks ids
  // including the canonical first.
  const canonical = (dump.customers.find((c) => c.merged_into_id == null)?.id ??
    ids[0]) as CustomerId;

  return {
    tenantId: args.tenantId,
    canonicalCustomerId: canonical,
    aliasCustomerIds: ids.filter((i) => i !== canonical),
    exportedAt: new Date().toISOString(),
    ...dump,
    recordings,
  };
}

// ---------- Delete ----------

export interface DeleteCustomerArgs {
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly storage: ObjectStorage;
}

export interface DeleteCustomerResult {
  readonly customerIdsDeleted: readonly CustomerId[];
  readonly recordingsDeleted: readonly string[];
}

// Delete every database row and R2 object that belongs to a customer
// cascade. Idempotent: deleting an already-deleted customer returns
// {customerIdsDeleted: [], recordingsDeleted: []}. Throws when the
// FK guard on a child row fails — this should not happen if the
// schema is up to date.
export async function deleteCustomerData(args: DeleteCustomerArgs): Promise<DeleteCustomerResult> {
  const ids = await findCustomerCascade(args.tenantId, args.customerId);
  if (!ids || ids.length === 0) {
    return { customerIdsDeleted: [], recordingsDeleted: [] };
  }

  // Enumerate R2 keys before the DB delete so we don't lose the join
  // back to customer_id once the rows are gone.
  const recordingKeys: string[] = [];
  for (const id of ids) {
    const keys = await args.storage.listRecordingsForCustomer({
      tenantId: args.tenantId,
      customerId: id,
    });
    recordingKeys.push(...keys);
  }

  await withTenant(args.tenantId, async (client) => {
    // Anonymize tables we keep for tax / audit — actions, external_*.
    // (external_* already SET NULL on FK; do it explicitly anyway so
    // the delete is order-independent.)
    await client.query('UPDATE actions SET customer_id = NULL WHERE customer_id = ANY($1)', [ids]);
    await client.query(
      'UPDATE external_invoices SET customer_id = NULL WHERE customer_id = ANY($1)',
      [ids],
    );
    await client.query(
      'UPDATE external_payments SET customer_id = NULL WHERE customer_id = ANY($1)',
      [ids],
    );

    // Delete tables that have ON DELETE RESTRICT on customer_id —
    // those would block the customers DELETE if we left them.
    await client.query('DELETE FROM payments WHERE customer_id = ANY($1)', [ids]);
    await client.query('DELETE FROM invoices WHERE customer_id = ANY($1)', [ids]);
    await client.query('DELETE FROM bookings WHERE customer_id = ANY($1)', [ids]);

    // Aliases first, then canonical. customers.merged_into_id has
    // default ON DELETE behavior (NO ACTION) — must delete leaves
    // before the root.
    await client.query('DELETE FROM customers WHERE merged_into_id = ANY($1)', [ids]);
    await client.query('DELETE FROM customers WHERE id = ANY($1)', [ids]);
  });

  // R2 deletes happen outside the DB transaction — if R2 fails after
  // the DB commit, we have orphan objects we can later sweep via
  // listRecordingsForCustomer (the prefix is now empty of valid
  // owner). Acceptable v0 trade-off.
  const deleted: string[] = [];
  for (const key of recordingKeys) {
    await args.storage.deleteObject({ key });
    deleted.push(key);
  }

  return {
    customerIdsDeleted: ids,
    recordingsDeleted: deleted,
  };
}

function parseCallIdFromKey(key: string): string | null {
  // recordings/<tenant>/<customer>/<callId>.<ext>
  const match = key.match(/\/([^/]+)\.[^/]+$/);
  return match?.[1] ?? null;
}

function parseExtensionFromKey(key: string): string | null {
  const match = key.match(/\.([^./]+)$/);
  return match?.[1] ?? null;
}
