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
import type { OperatorId } from '../domain/types.js';
import type { ObjectStorage } from '../storage/r2.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';

// ---------- Cascade resolution ----------

export interface CustomerCascade {
  readonly canonicalId: CustomerId;
  // canonicalId, followed by alias ids in stable order. Always non-empty
  // when this struct is returned (vs the function returning null).
  readonly allIds: readonly CustomerId[];
}

// Resolve every customer id that is "the same person" as the input:
// the canonical (root, merged_into_id IS NULL) followed by every alias
// whose merged_into_id chain ends at the canonical. The canonical is
// always returned first; aliases follow in id-asc order.
//
// Returns null if the input id doesn't exist (RLS-isolated lookup), or
// if the input is an alias whose chain leads nowhere (orphaned alias —
// the cascade has no root to anchor on).
//
// Both CTEs use `UNION` (deduplicating) rather than `UNION ALL` so a
// cycle in merged_into_id (A→B→A — pathological but possible from
// concurrent merges or a botched manual UPDATE) terminates instead of
// looping until statement_timeout. Without dedup the recursion would
// hold a pool client indefinitely; that's a real DoS surface for a
// compliance flow.
export async function findCustomerCascade(
  tenantId: TenantId,
  startId: CustomerId,
): Promise<CustomerCascade | null> {
  return withTenant(tenantId, async (client) => {
    // Walk merged_into_id up to the canonical row.
    const canonicalResult = await client.query<{ id: string }>(
      `WITH RECURSIVE walk AS (
         SELECT id, merged_into_id
           FROM customers WHERE id = $1
         UNION
         SELECT c.id, c.merged_into_id
           FROM customers c
           JOIN walk w ON w.merged_into_id = c.id
       )
       SELECT id FROM walk WHERE merged_into_id IS NULL LIMIT 1`,
      [startId],
    );
    const canonicalRaw = canonicalResult.rows[0]?.id;
    if (!canonicalRaw) return null;
    const canonicalId = toCustomerId(canonicalRaw);

    // Find every customer that points at the canonical, transitively.
    // ORDER BY (merged_into_id IS NULL) DESC puts the canonical first;
    // ties (impossible by uniqueness, but keeps the order deterministic)
    // break by id.
    const aliasResult = await client.query<{ id: string }>(
      `WITH RECURSIVE descend AS (
         SELECT id, merged_into_id FROM customers WHERE id = $1
         UNION
         SELECT c.id, c.merged_into_id FROM customers c
           JOIN descend d ON c.merged_into_id = d.id
       )
       SELECT id FROM descend
        ORDER BY (merged_into_id IS NULL) DESC, id ASC`,
      [canonicalRaw],
    );
    const allIds = aliasResult.rows.map((r) => toCustomerId(r.id));
    return { canonicalId, allIds };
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
  // Per-customer-id storage failures encountered while enumerating
  // recordings. The export still returns successfully when this is
  // non-empty; the SAR receiver knows which slice of recordings is
  // missing and can re-request.
  readonly recordingErrors: readonly { readonly customerId: CustomerId; readonly error: string }[];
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
  const cascade = await findCustomerCascade(args.tenantId, args.customerId);
  if (!cascade) return null;
  const ids = cascade.allIds;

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
  // can play back. A storage failure on any one customer is captured
  // as a per-id error rather than aborting the whole export — the
  // SAR is still useful with partial recording metadata.
  const recordings: RecordingExport[] = [];
  const recordingErrors: { customerId: CustomerId; error: string }[] = [];
  for (const id of ids) {
    try {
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
          ...(args.signedUrlTtlSeconds !== undefined
            ? { ttlSeconds: args.signedUrlTtlSeconds }
            : {}),
        });
        recordings.push({ objectKey: key, signedUrl: url });
      }
    } catch (err) {
      recordingErrors.push({
        customerId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    tenantId: args.tenantId,
    canonicalCustomerId: cascade.canonicalId,
    aliasCustomerIds: ids.filter((i) => i !== cascade.canonicalId),
    exportedAt: new Date().toISOString(),
    ...dump,
    recordings,
    recordingErrors,
  };
}

// ---------- Delete ----------

export interface DeleteCustomerArgs {
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly storage: ObjectStorage;
  // Operator who initiated the deletion. Recorded on the audit event
  // emitted inside the same transaction as the cascade delete.
  readonly operatorId: OperatorId;
}

export interface DeleteCustomerResult {
  readonly customerIdsDeleted: readonly CustomerId[];
  readonly recordingsDeleted: readonly string[];
  // Per-key R2 delete failures. The DB delete commits regardless;
  // these are orphan recordings the operator (or a future sweep job)
  // needs to clean up. The audit event records the count too.
  readonly recordingDeleteErrors: readonly { readonly key: string; readonly error: string }[];
}

// Delete every database row and R2 object that belongs to a customer
// cascade. Idempotent: deleting an already-deleted customer returns
// the empty result. Emits a `customer.data_deleted` audit event in
// the same transaction as the cascade delete so the destructive op
// appears in the append-only log.
//
// R2 delete failures are caught per key and recorded in
// recordingDeleteErrors rather than aborting the function — once the
// DB commits, the customer's PII is gone from reeve's authoritative
// stores; surviving recordings are operationally annoying but no
// longer reachable through the app, and the operator can re-run with
// a working storage handle to sweep them. (The keys are also in the
// audit event payload so they're recoverable from the events table.)
export async function deleteCustomerData(args: DeleteCustomerArgs): Promise<DeleteCustomerResult> {
  const cascade = await findCustomerCascade(args.tenantId, args.customerId);
  if (!cascade) {
    return { customerIdsDeleted: [], recordingsDeleted: [], recordingDeleteErrors: [] };
  }
  const ids = cascade.allIds;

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

    // Audit event: lands in the same transaction as the deletes so
    // the destructive op is unambiguous in the append-only log.
    // recording_keys is in the payload so even a failed R2 sweep
    // leaves the keys recoverable from the events table.
    await emitEventIn(client, args.tenantId, {
      eventType: 'customer.data_deleted',
      actor: `operator:${args.operatorId}`,
      payload: {
        canonical_customer_id: cascade.canonicalId,
        customer_ids: ids,
        recording_keys: recordingKeys,
        recording_count: recordingKeys.length,
      },
    });
  });

  // R2 deletes happen outside the DB transaction. Per-key try/catch:
  // we don't want one failed object to leave the rest orphaned and
  // unreported.
  const deleted: string[] = [];
  const errors: { key: string; error: string }[] = [];
  for (const key of recordingKeys) {
    try {
      await args.storage.deleteObject({ key });
      deleted.push(key);
    } catch (err) {
      errors.push({ key, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    customerIdsDeleted: ids,
    recordingsDeleted: deleted,
    recordingDeleteErrors: errors,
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
