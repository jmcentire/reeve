// Baton client types. The schema + version constants now live in
// @stack/covenant; the BatonClient transport contract + the Network/
// Server/Client error classes stay Reeve-local because they describe
// Reeve's HTTP boundary with a specific Baton instance.
//
// The contract Baton owes Reeve (per ~/Code/baton, when that lands as a
// real service):
//   POST /v1/events
//   Body: { event_id, event_type, schema_version, occurred_at, payload }
//   Response: 200 { accepted: true, duplicate: boolean }
//   - duplicate=false on first emit
//   - duplicate=true on any later emit with the same event_id (idempotent)
//   - 4xx for malformed events (schema_version unknown, event_id malformed)
//   - 5xx for Baton-side failures
//
// schema_version is INCREMENTED whenever the BatonEvent shape changes in
// a non-backward-compatible way. Old reconcilers that see a version they
// don't recognize quarantine the row (they DO NOT attempt to parse).

import type { BatonEvent } from '@stack/covenant/contracts/reeve-baton-event.contract';

export {
  BATON_EVENT_CONTRACT_ID,
  type BatonEvent,
  BatonEventSchema,
  CURRENT_BATON_SCHEMA_VERSION,
} from '@stack/covenant/contracts/reeve-baton-event.contract';

export type BatonEmitResult = {
  readonly accepted: boolean;
  readonly duplicate: boolean;
};

// Errors Reeve's BatonClient can raise. Each maps to a specific recovery
// path in emitToBaton.
export class BatonNetworkError extends Error {
  override readonly name = 'BatonNetworkError';
  readonly originalCause: Error | undefined;
  constructor(message: string, originalCause?: Error) {
    super(`baton: ${message}`);
    this.originalCause = originalCause;
  }
}

// Baton returned a 5xx — transient. emitToBaton stores in manifest for retry.
export class BatonServerError extends Error {
  override readonly name = 'BatonServerError';
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`baton: server error ${status}: ${body.slice(0, 200)}`);
  }
}

// Baton returned a 4xx — programmer error (bad event shape, unknown version).
// emitToBaton does NOT retry; surfaces to caller for human triage.
export class BatonClientError extends Error {
  override readonly name = 'BatonClientError';
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`baton: client error ${status}: ${body.slice(0, 200)}`);
  }
}

export interface BatonClient {
  emit(event: BatonEvent, signal: AbortSignal): Promise<BatonEmitResult>;
}
