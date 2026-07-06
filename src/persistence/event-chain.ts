// Hash chain over the events table. The structural Tessera (#90)
// integration. Every event records the SHA-256 of its predecessor
// in the same tenant's chain, plus its own SHA-256 over a canonical
// representation. Verification walks the chain and recomputes;
// mismatch flags tampering.
//
// Why bother when triggers already enforce append-only:
//   - DROP TRIGGER + INSERT is one privileged operation away.
//   - Backup-restore paths can rewrite history.
//   - Compliance-grade audit asks for tamper-evident logs that survive
//     even the database administrator.
//
// What this is NOT:
//   - A blockchain. Single writer, no consensus.
//   - A signature scheme. The chain proves order and content; it does
//     not prove identity. (Signing is a Tessera-sidecar v1+ concern.)
//   - A guarantee against forward forgery by someone with full DB
//     access who also recomputes the chain. That's a known limit of
//     application-layer chains; the eventual sidecar (Tessera Rust
//     binary) writes its own externally-anchored chain to a separate
//     volume so a DBA can't trivially cover their tracks.
//
// Concurrency: per-tenant pg_advisory_xact_lock serializes inserts in
// a single tenant's chain. Cross-tenant inserts run unblocked. The
// lock key is hashtext(tenant_id) which is stable across processes
// and well-distributed. The lock is released at COMMIT/ROLLBACK
// automatically.
//
// Canonical form: JSON with keys sorted alphabetically. occurred_at is
// serialized via ISO 8601 (Date.toISOString()), correlation_id and
// prev_hash use null literally for absent values. The exact form is
// fixed at v1; any future schema change to the chain bumps the
// canonicalization version (TODO: include CHAIN_VERSION as a hashed
// field once Tessera sidecar arrives and may prefer v2).

import { createHash } from 'node:crypto';
import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

// Type alias for the pg client a withTenant block hands its callback.
type PgClient = Parameters<Parameters<typeof withTenant>[1]>[0];

// The fields included in the canonical hash. Adding a column to
// `events` does NOT automatically include it in the hash — append it
// here intentionally and bump the version. Removing a field is a hard
// break: existing events cannot be reverified.
export interface ChainableEvent {
  readonly id: string;
  readonly tenantId: string;
  readonly eventType: string;
  readonly actor: string;
  readonly correlationId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
  readonly prevHash: string | null;
}

// Compute the hex SHA-256 over a canonical JSON serialization of the
// event. Stable across runs because keys are sorted and Date is
// serialized via toISOString().
export function computeEventHash(event: ChainableEvent): string {
  const canonical = canonicalJson({
    id: event.id,
    tenant_id: event.tenantId,
    event_type: event.eventType,
    actor: event.actor,
    correlation_id: event.correlationId,
    payload: event.payload,
    occurred_at: event.occurredAt.toISOString(),
    prev_hash: event.prevHash,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

// Acquire the per-tenant chain lock inside a transaction. Held until
// commit/rollback. Caller is responsible for being inside a tx (the
// Postgres documentation refers to this as `pg_advisory_xact_lock`).
export async function lockTenantChain(client: PgClient, tenantId: TenantId): Promise<void> {
  // hashtext returns int4 which is the lock key Postgres expects.
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenantId]);
}

// Read the most recent chain head for the tenant. Returns null when
// the tenant has no chained events yet (chain root, or pre-migration
// rows only). Orders by chain_seq (BIGSERIAL) for total monotonic
// ordering — earlier we used (occurred_at DESC, id DESC), but
// JavaScript's millisecond-precision timestamps caused non-
// deterministic head selection under ties, leading to forked chains.
export async function getChainHead(client: PgClient, _tenantId: TenantId): Promise<string | null> {
  // RLS scopes the query to the current tenant via app.current_tenant_id;
  // _tenantId is taken as evidence that the caller has set tenant
  // context (and is unused in the SQL itself).
  const result = await client.query<{ this_hash: string }>(
    `SELECT this_hash
       FROM events
      WHERE this_hash <> ''
      ORDER BY chain_seq DESC
      LIMIT 1`,
  );
  const row = result.rows[0];
  return row ? row.this_hash : null;
}

// Walk the chain by following the hash links themselves rather than
// by timestamp order. The chain is fundamentally a linked list keyed
// on (prev_hash → this_hash); using `occurred_at ASC` as a proxy
// would mis-order events that share a millisecond timestamp. Walking
// by link is also what makes tampering (forks, orphaned chains)
// directly observable.
//
// Algorithm:
//   1. Pull every chained event for the tenant into memory (keyed by
//      its this_hash so the next-link lookup is O(1)).
//   2. Identify the chain root: the unique event with prev_hash=NULL.
//      Multiple NULLs = forked chain (tampering). Zero NULLs +
//      non-empty event set = orphaned chain (the root was deleted).
//   3. Walk forward from the root, recomputing each event's hash and
//      checking it matches stored. Each step expects exactly one
//      successor (event whose prev_hash equals the current
//      this_hash); zero successors = chain end; two or more = fork.
//   4. After the walk, every chained event must have been visited.
//      Unvisited events = orphaned subchain.
//
// Pre-chain rows (this_hash='') are tolerated and reported separately.
export interface VerifyChainResult {
  readonly chainedEvents: number;
  readonly preChainEvents: number;
  readonly tamperedAtEventId: string | null;
  readonly tamperedReason: string | null;
}

interface ChainRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly event_type: string;
  readonly actor: string;
  readonly correlation_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly occurred_at: Date;
  readonly prev_hash: string | null;
  readonly this_hash: string;
}

export async function verifyEventChain(tenantId: TenantId): Promise<VerifyChainResult> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<ChainRow>(
      `SELECT id, tenant_id, event_type, actor, correlation_id, payload,
              occurred_at, prev_hash, this_hash
         FROM events`,
    );

    let preChainEvents = 0;
    const chainedById = new Map<string, ChainRow>();
    const successorsByPrev = new Map<string, ChainRow[]>();
    const roots: ChainRow[] = [];

    for (const row of result.rows) {
      if (row.this_hash === '') {
        preChainEvents += 1;
        continue;
      }
      chainedById.set(row.id, row);
      if (row.prev_hash === null) {
        roots.push(row);
      } else {
        const list = successorsByPrev.get(row.prev_hash);
        if (list) {
          list.push(row);
        } else {
          successorsByPrev.set(row.prev_hash, [row]);
        }
      }
    }

    if (chainedById.size === 0) {
      return {
        chainedEvents: 0,
        preChainEvents,
        tamperedAtEventId: null,
        tamperedReason: null,
      };
    }

    if (roots.length === 0) {
      return {
        chainedEvents: 0,
        preChainEvents,
        tamperedAtEventId: chainedById.values().next().value?.id ?? null,
        tamperedReason:
          'no chain root: every chained event has a prev_hash but no event has prev_hash=NULL',
      };
    }

    if (roots.length > 1) {
      return {
        chainedEvents: 0,
        preChainEvents,
        tamperedAtEventId: roots[1]?.id ?? null,
        tamperedReason: `multiple chain roots: ${roots.length} events have prev_hash=NULL (only one is allowed per tenant)`,
      };
    }

    const root = roots[0];
    if (!root) {
      // Unreachable because we just checked roots.length === 1, but
      // narrow the union for the type system.
      return {
        chainedEvents: 0,
        preChainEvents,
        tamperedAtEventId: null,
        tamperedReason: null,
      };
    }
    const visited = new Set<string>();
    let cursor: ChainRow | undefined = root;

    while (cursor) {
      visited.add(cursor.id);
      const recomputed = computeEventHash({
        id: cursor.id,
        tenantId: cursor.tenant_id,
        eventType: cursor.event_type,
        actor: cursor.actor,
        correlationId: cursor.correlation_id,
        payload: cursor.payload,
        occurredAt: cursor.occurred_at,
        prevHash: cursor.prev_hash,
      });
      if (recomputed !== cursor.this_hash) {
        return {
          chainedEvents: visited.size - 1,
          preChainEvents,
          tamperedAtEventId: cursor.id,
          tamperedReason: `recomputed this_hash ${recomputed} does not match stored ${cursor.this_hash}`,
        };
      }
      const next = successorsByPrev.get(cursor.this_hash);
      if (!next || next.length === 0) {
        cursor = undefined;
      } else if (next.length > 1) {
        return {
          chainedEvents: visited.size,
          preChainEvents,
          tamperedAtEventId: next[1]?.id ?? null,
          tamperedReason: `chain fork: ${next.length} events share prev_hash ${cursor.this_hash}`,
        };
      } else {
        cursor = next[0];
      }
    }

    if (visited.size !== chainedById.size) {
      // Find an orphaned event — one we never reached from the root.
      for (const [id, row] of chainedById) {
        if (!visited.has(id)) {
          return {
            chainedEvents: visited.size,
            preChainEvents,
            tamperedAtEventId: id,
            tamperedReason: `orphaned event: prev_hash ${row.prev_hash ?? 'NULL'} does not link back to the chain root`,
          };
        }
      }
    }

    return {
      chainedEvents: visited.size,
      preChainEvents,
      tamperedAtEventId: null,
      tamperedReason: null,
    };
  });
}

// A recent audited (chained) event, for the operator-facing chain view. The
// operator audit-chain page shows this alongside the verification status so
// "see the chain" is literally possible — not just a pass/fail badge. Read-only;
// RLS scopes to the current tenant via withTenant. Newest-first by chain_seq,
// the same total monotonic order getChainHead uses. Pre-chain rows (this_hash='')
// are excluded — they carry no linkage to display.
export interface RecentChainEvent {
  readonly id: string;
  readonly eventType: string;
  readonly actor: string;
  readonly occurredAt: Date;
  readonly thisHash: string;
  readonly prevHash: string | null;
}

export async function listRecentChainEvents(
  tenantId: TenantId,
  limit = 20,
): Promise<RecentChainEvent[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{
      id: string;
      event_type: string;
      actor: string;
      occurred_at: Date;
      this_hash: string;
      prev_hash: string | null;
    }>(
      `SELECT id, event_type, actor, occurred_at, this_hash, prev_hash
         FROM events
        WHERE this_hash <> ''
        ORDER BY chain_seq DESC
        LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      eventType: row.event_type,
      actor: row.actor,
      occurredAt: row.occurred_at,
      thisHash: row.this_hash,
      prevHash: row.prev_hash,
    }));
  });
}

// Canonical JSON. Sorts object keys alphabetically at every level so
// the byte sequence is deterministic regardless of whatever order the
// caller built the object in. Pulled out as a separate function
// because the hash is sensitive to it; tested independently.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${pairs.join(',')}}`;
}
