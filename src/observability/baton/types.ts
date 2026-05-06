// Baton client types. Slice 3 of the production-stability roadmap.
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

import { z } from 'zod';

// Latest schema version this codebase emits + understands. Bump when
// adding non-backward-compatible fields. Recovery code reads
// payload.schema_version BEFORE attempting to parse the event body.
export const CURRENT_BATON_SCHEMA_VERSION = 1 as const;

// Zod schema covenant uses to validate events before emit. Keep in sync
// with the BatonEvent type below.
export const BatonEventSchema = z.object({
  event_id: z.string().uuid('event_id must be a UUID').min(1, 'event_id is required'),
  schema_version: z.number().int().min(1),
  event_type: z
    .string()
    .min(1, 'event_type is required')
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'event_type must be dotted lowercase'),
  occurred_at: z
    .string()
    .datetime({ offset: true, message: 'occurred_at must be an ISO 8601 timestamp' }),
  payload: z.record(z.unknown()),
});

export type BatonEvent = {
  // UUIDv4 generated at the call site of emitToBaton. Baton dedupes by
  // this value. Replays MUST use the same event_id; never regenerate.
  readonly event_id: string;
  // Schema version of the BatonEvent shape itself. NOT the payload's
  // domain version. Required for reconciler safety: a reconciler running
  // older code than the writer reads this BEFORE parsing payload, and
  // quarantines if it doesn't recognize the version.
  readonly schema_version: number;
  // What the event represents. Free-form per Baton's catalog (e.g.,
  // 'reeve.action.shipped', 'reeve.alarm.fired').
  readonly event_type: string;
  // ISO timestamp at which the event semantically occurred. May be
  // earlier than the actual emit time when replaying.
  readonly occurred_at: string;
  // Domain payload. Baton stores opaquely; consumers (canary auto-promote,
  // alarm response handlers) interpret per event_type.
  readonly payload: Readonly<Record<string, unknown>>;
};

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
