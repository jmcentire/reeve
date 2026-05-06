// Tessera attestation cron. Every 5 minutes, attests the next batch
// of un-attested events. No-op when TESSERA_SIGNING_KEY_PRIVATE_PEM
// is unset.

import { logger } from '../observability/logger.js';
import { exportAttestationOnce } from '../observability/tessera/exporter.js';

export type AttestRunResult = {
  readonly status: 'no_op' | 'no_events' | 'attested';
  readonly batch_id?: string;
  readonly batch_size?: number;
};

export async function attestEventsToTessera(): Promise<AttestRunResult> {
  try {
    const r = await exportAttestationOnce();
    if (r.status === 'attested') {
      return { status: 'attested', batch_id: r.receipt.batch_id, batch_size: r.receipt.batch_size };
    }
    return { status: r.status };
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      'tessera.attest_failed',
    );
    throw err;
  }
}
