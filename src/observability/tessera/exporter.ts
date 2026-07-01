// Tessera attestation exporter — emits Ed25519-signed receipts over
// Reeve's event-chain root, writes them to R2 for offline
// verification. The events table already maintains prev_hash/this_hash
// per row (Tessera-shape); the exporter signs a batch's root_hash
// (the this_hash of the last event) so any holder of the public key
// can verify the chain advanced legitimately.
//
// Receipt shape:
//   {
//     batch_id, signer_key_id, signed_at,
//     first_event_id, last_event_id, root_hash, prev_root_hash,
//     signature  // Ed25519 over canonical JSON of the rest
//   }
//
// When TESSERA_SIGNING_KEY_PRIVATE_PEM is unset, this is a no-op
// with a once-at-boot warn log (same graceful pattern as the
// chronicler shipper).
//
// SEQ16 — single-flight. The exporter runs on a cron AND can be kicked
// manually; two overlapping runs would each read the same unattested
// event range, both compute a receipt off the same prev_root_hash, and
// insert TWO receipts for one range — forking the audit chain (the next
// run's `prev_root_hash` becomes non-deterministic). The read + attest +
// advance-root-hash is therefore done as ONE atomic unit under a
// transaction-scoped Postgres advisory lock (pg_try_advisory_xact_lock).
// A concurrent invocation that cannot take the lock is a no-op — it reads
// and marks nothing, so the lock holder attests the range and the next
// scheduled run picks up anything past this batch. No work is dropped, and
// the lock auto-releases on COMMIT/ROLLBACK so a crash cannot wedge it.

import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type pg from 'pg';
import { loadEnv } from '../../config/env.js';
import { getAuthPool } from '../../persistence/auth-pool.js';
import { logger } from '../logger.js';

const BATCH_SIZE = 500;

// Stable single-flight key. hashtext($1) matches the codebase's advisory-
// lock idiom (event-chain.lockTenantChain, signet OAuth refresh). Any two
// concurrent exporter invocations contend on this one lock.
const EXPORT_LOCK_KEY = 'reeve:tessera:exporter';

export type TesseraReceipt = {
  readonly batch_id: string;
  readonly signer_key_id: string;
  readonly signed_at: string;
  readonly first_event_id: string;
  readonly last_event_id: string;
  readonly root_hash: string;
  readonly prev_root_hash: string | null;
  readonly batch_size: number;
  readonly signature: string; // base64
};

type SigningKey = { readonly key: ReturnType<typeof createPrivateKey>; readonly id: string };

let warnedUnconfigured = false;
let cachedSigningKey: ReturnType<typeof createPrivateKey> | undefined;

// Test seam: integration tests share one module registry (vitest
// isolate:false) with a process-cached env, so TESSERA_SIGNING_KEY_PRIVATE_PEM
// cannot be injected per-test through the environment. This override lets a
// test supply a real Ed25519 key so the attest path — and its single-flight
// lock — can be exercised. Not used in production.
let signingKeyOverrideForTest: SigningKey | null = null;

export function __test_setSigningKeyOverride(override: SigningKey | null): void {
  signingKeyOverrideForTest = override;
}

// GAP-F-008: cheap configured-or-not check for the stack-health probe.
// True when signing material is present (the local exporter is live);
// false when unset (the probe records tessera as 'cold' = not
// provisioned in this environment). Does not construct the key.
export function isTesseraConfigured(): boolean {
  return Boolean(loadEnv().TESSERA_SIGNING_KEY_PRIVATE_PEM);
}
let cachedSignerKeyId: string | undefined;

function getSigningKey(): SigningKey | null {
  if (signingKeyOverrideForTest) {
    return signingKeyOverrideForTest;
  }
  const env = loadEnv();
  if (!env.TESSERA_SIGNING_KEY_PRIVATE_PEM) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      logger.info(
        { component: 'tessera' },
        'tessera.unconfigured: TESSERA_SIGNING_KEY_PRIVATE_PEM unset; exporter is a no-op',
      );
    }
    return null;
  }
  if (!cachedSigningKey) {
    cachedSigningKey = createPrivateKey({
      key: env.TESSERA_SIGNING_KEY_PRIVATE_PEM,
      format: 'pem',
    });
    if (env.TESSERA_SIGNING_KEY_ID) {
      cachedSignerKeyId = env.TESSERA_SIGNING_KEY_ID;
    } else {
      // Derive a stable id from the public key bytes (first 16 hex chars
      // of the SHA-256 of the DER public key). Lets operators rotate
      // signing keys and downstream verifiers recognize the new key.
      const pub = createPublicKey(cachedSigningKey).export({ format: 'der', type: 'spki' });
      cachedSignerKeyId = createHash('sha256').update(pub).digest('hex').slice(0, 16);
    }
  }
  return { key: cachedSigningKey, id: cachedSignerKeyId ?? 'unknown' };
}

type UnattestedEvent = {
  readonly id: string;
  readonly this_hash: string;
};

async function readUnattestedBatch(client: pg.PoolClient): Promise<readonly UnattestedEvent[]> {
  const r = await client.query<UnattestedEvent>(
    `SELECT id, this_hash
       FROM events
      WHERE tessera_attested_at IS NULL
      ORDER BY occurred_at ASC, id ASC
      LIMIT $1`,
    [BATCH_SIZE],
  );
  return r.rows;
}

async function readPreviousRootHash(client: pg.PoolClient): Promise<string | null> {
  const r = await client.query<{ root_hash: string }>(
    'SELECT root_hash FROM tessera_receipts ORDER BY signed_at DESC LIMIT 1',
  );
  return r.rows[0]?.root_hash ?? null;
}

function canonicalJson(obj: Record<string, unknown>): string {
  // Stable key ordering for sig-input determinism.
  const keys = Object.keys(obj).sort();
  return JSON.stringify(
    keys.reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = obj[k];
      return acc;
    }, {}),
  );
}

export type ExportResult =
  | { readonly status: 'no_op'; readonly reason: string }
  | { readonly status: 'no_events' }
  | { readonly status: 'attested'; readonly receipt: TesseraReceipt };

// The transactional core: acquire the single-flight lock, then read +
// attest + advance the root hash atomically. Returns the receipt on
// success so the caller can log + upload to R2 AFTER the connection is
// released (don't hold a pooled connection across the R2 network call).
async function attestUnderLock(signing: SigningKey): Promise<ExportResult> {
  const pool = getAuthPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Single-flight guard. pg_try_advisory_xact_lock returns immediately:
    // true if this transaction took the lock, false if another exporter
    // holds it. A run that does not get the lock reads and marks nothing,
    // so it is a pure no-op — the holder attests this range and the next
    // scheduled run picks up whatever is left. No work is dropped.
    const lockRes = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
      [EXPORT_LOCK_KEY],
    );
    if (!lockRes.rows[0]?.locked) {
      await client.query('ROLLBACK');
      return { status: 'no_op', reason: 'export already in progress (advisory lock held)' };
    }

    // Read the batch and previous root hash UNDER the lock so exactly one
    // exporter ever observes a given unattested range and the
    // prev_root_hash chain advances without a fork.
    const events = await readUnattestedBatch(client);
    const first = events[0];
    const last = events[events.length - 1];
    if (!first || !last) {
      await client.query('ROLLBACK');
      return { status: 'no_events' };
    }
    const prevRootHash = await readPreviousRootHash(client);

    const batchId = randomUUID();
    const signedAt = new Date().toISOString();

    const sigInput: Record<string, unknown> = {
      batch_id: batchId,
      signer_key_id: signing.id,
      signed_at: signedAt,
      first_event_id: first.id,
      last_event_id: last.id,
      root_hash: last.this_hash,
      prev_root_hash: prevRootHash,
      batch_size: events.length,
    };
    const canonical = canonicalJson(sigInput);
    const signature = sign(null, Buffer.from(canonical, 'utf8'), signing.key).toString('base64');

    const receipt: TesseraReceipt = {
      batch_id: batchId,
      signer_key_id: signing.id,
      signed_at: signedAt,
      first_event_id: first.id,
      last_event_id: last.id,
      root_hash: last.this_hash,
      prev_root_hash: prevRootHash,
      batch_size: events.length,
      signature,
    };

    await client.query(
      `INSERT INTO tessera_receipts
         (batch_id, first_event_id, last_event_id, root_hash, prev_root_hash,
          signer_key_id, signature_b64, signed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [batchId, first.id, last.id, last.this_hash, prevRootHash, signing.id, signature, signedAt],
    );
    const ids = events.map((e) => e.id);
    await client.query(
      `UPDATE events
          SET tessera_attested_at = $2::timestamptz, tessera_batch_id = $3
        WHERE id = ANY($1::uuid[])`,
      [ids, signedAt, batchId],
    );
    await client.query('COMMIT'); // releases the advisory lock
    return { status: 'attested', receipt };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function exportAttestationOnce(): Promise<ExportResult> {
  const signing = getSigningKey();
  if (!signing) {
    return { status: 'no_op', reason: 'TESSERA_SIGNING_KEY_PRIVATE_PEM not configured' };
  }

  const result = await attestUnderLock(signing);
  if (result.status !== 'attested') {
    return result;
  }
  const { receipt } = result;

  logger.info(
    {
      batch_id: receipt.batch_id,
      batch_size: receipt.batch_size,
      first_event_id: receipt.first_event_id,
      last_event_id: receipt.last_event_id,
      signer_key_id: receipt.signer_key_id,
    },
    'tessera.batch_attested',
  );

  // R2 upload: best-effort, OUTSIDE the lock/transaction. The receipt is
  // durable in pg already; R2 gives consumers a public canonical artifact
  // to verify offline.
  await uploadReceiptToR2(receipt).catch((err) => {
    logger.warn(
      { batch_id: receipt.batch_id, err: err instanceof Error ? err.message : String(err) },
      'tessera.r2_upload_failed',
    );
  });

  return result;
}

let cachedS3Client: S3Client | undefined;

function getR2Client(): { client: S3Client; bucket: string } | null {
  const env = loadEnv();
  if (!env.TESSERA_R2_BUCKET || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    return null;
  }
  if (!cachedS3Client) {
    const endpoint = env.R2_ENDPOINT ?? env.CF_R2_AWS_S3_API;
    cachedS3Client = new S3Client({
      region: 'auto',
      ...(endpoint ? { endpoint } : {}),
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY_ID,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      },
      forcePathStyle: true,
    });
  }
  return { client: cachedS3Client, bucket: env.TESSERA_R2_BUCKET };
}

async function uploadReceiptToR2(receipt: TesseraReceipt): Promise<void> {
  const r2 = getR2Client();
  if (!r2) return;
  const key = `tessera/receipts/${receipt.batch_id}.json`;
  const body = JSON.stringify(receipt, null, 2);
  await r2.client.send(
    new PutObjectCommand({
      Bucket: r2.bucket,
      Key: key,
      Body: body,
      ContentType: 'application/json',
    }),
  );
  // Mark uploaded in pg for the read endpoint to surface the URL.
  const pool = getAuthPool();
  await pool.query(
    `UPDATE tessera_receipts
        SET r2_key = $2, r2_uploaded_at = now()
      WHERE batch_id = $1`,
    [receipt.batch_id, key],
  );
}
