// /v1/attestations/latest — public read of the most recent Tessera
// receipt. Lets external verifiers confirm the chain advanced
// without standing access to Reeve's database. The signature can
// be verified against TESSERA_SIGNING_KEY_PUBLIC_PEM.

import { type Context, Hono } from 'hono';
import { getAuthPool } from '../persistence/auth-pool.js';

type ReceiptRow = {
  batch_id: string;
  first_event_id: string;
  last_event_id: string;
  root_hash: string;
  prev_root_hash: string | null;
  signer_key_id: string;
  signature_b64: string;
  signed_at: Date;
  r2_key: string | null;
  r2_uploaded_at: Date | null;
};

async function latestHandler(c: Context): Promise<Response> {
  const pool = getAuthPool();
  const r = await pool.query<ReceiptRow>(
    `SELECT batch_id, first_event_id, last_event_id, root_hash,
            prev_root_hash, signer_key_id, signature_b64, signed_at,
            r2_key, r2_uploaded_at
       FROM tessera_receipts
      ORDER BY signed_at DESC
      LIMIT 1`,
  );
  const row = r.rows[0];
  if (!row) {
    return c.json({ status: 'no_attestations' }, 404);
  }
  return c.json({
    batch_id: row.batch_id,
    first_event_id: row.first_event_id,
    last_event_id: row.last_event_id,
    root_hash: row.root_hash,
    prev_root_hash: row.prev_root_hash,
    signer_key_id: row.signer_key_id,
    signature: row.signature_b64,
    signed_at: row.signed_at.toISOString(),
    r2_key: row.r2_key,
    r2_uploaded_at: row.r2_uploaded_at ? row.r2_uploaded_at.toISOString() : null,
  });
}

export function attestationRoutes(): Hono {
  const app = new Hono();
  app.get('/v1/attestations/latest', latestHandler);
  return app;
}
