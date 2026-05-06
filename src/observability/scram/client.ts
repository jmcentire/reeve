// Scram HTTP client. Scram is the emergency kill-switch coordinator
// (~/Code/scram). Reeve registers its kill conditions at startup so
// Scram can fire actions if predicates trip. Per ADR-001, predicates
// are LOCAL CALLABLES — Scram's API persists metadata + arms manual-fire
// conditions, but auto-fire requires the owning component to register
// in-process. Reeve is TypeScript and Scram is Python, so Reeve uses
// HTTP-based registration with manual-fire semantics for V1.
//
// V2 plan (per scram ADR-002, deferred): HTTP trigger-URL predicates
// where Scram polls a Reeve-exposed predicate endpoint to evaluate.
//
// V1 client surface:
//   - registerCondition({ id, owner, action, ... })
//   - listConditions()
//   - fireCondition({ id, reason })
//
// Plus a boot-time SCRAM_FORCE_READONLY check (cached at module import
// per ADR-001, so runtime changes are ignored).

import { withResourceBudget } from '@stack/aegis';
import { loadEnv } from '../../config/env.js';
import { logger } from '../logger.js';

export type ScramKillAction =
  | 'process-exit'
  | 'rollback-to-checkpoint'
  | 'circuit-break-component'
  | 'tenant-quarantine'
  | 'global-readonly';

export type ScramCondition = {
  readonly id: string;
  readonly registered_by: string;
  readonly action: ScramKillAction;
  readonly description: string;
  readonly auto_fire: boolean;
  readonly live?: boolean;
  readonly requires_two_person?: boolean;
  readonly created_at?: string;
};

export type ScramRegisterResult =
  | { readonly status: 'ok' }
  | { readonly status: 'unreachable'; readonly reason: string };

let warnedUnconfigured = false;

function warnOnceUnconfigured(): void {
  if (warnedUnconfigured) return;
  warnedUnconfigured = true;
  logger.info(
    { component: 'scram' },
    'scram.unconfigured: SCRAM_HTTP_URL unset; kill-switch registration is a no-op',
  );
}

export function toScramConditionPayload(condition: ScramCondition): Record<string, unknown> {
  return {
    id: condition.id,
    description: condition.description,
    action: {
      kind: condition.action,
      config: {},
    },
    auto_fire: condition.auto_fire,
    requires_two_person: condition.requires_two_person ?? false,
    live: condition.live ?? false,
    registered_by: condition.registered_by,
  };
}

// Boot-only emergency override. Cached at module import per ADR-001 —
// runtime changes via env var manipulation are intentionally ignored.
// Use SCRAM_FORCE_READONLY=1 to recover from a bad release without
// redeploying: every mutating route returns 503; reads still flow.
const SCRAM_FORCE_READONLY: boolean = (() => {
  const v = process.env.SCRAM_FORCE_READONLY;
  return v === '1';
})();

export function isScramForceReadonly(): boolean {
  return SCRAM_FORCE_READONLY;
}

export async function registerScramCondition(
  condition: ScramCondition,
): Promise<ScramRegisterResult> {
  const env = loadEnv();
  if (!env.SCRAM_HTTP_URL) {
    warnOnceUnconfigured();
    return { status: 'unreachable', reason: 'SCRAM_HTTP_URL not configured' };
  }

  const url = new URL('/v1/conditions', env.SCRAM_HTTP_URL);

  try {
    return await withResourceBudget(
      {
        budget: { timeoutMs: 3_000, signalRespecting: true },
        tags: {
          component: 'reeve.observability.scram',
          op: 'http.register_condition',
        },
        primaryResourceClass: 'io',
      },
      async (signal) => {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (env.SCRAM_API_KEY) {
          headers.authorization = `Bearer ${env.SCRAM_API_KEY}`;
        }
        const res = await fetch(url, {
          method: 'POST',
          signal,
          headers,
          body: JSON.stringify(toScramConditionPayload(condition)),
        });
        if (!res.ok) {
          return {
            status: 'unreachable' as const,
            reason: `scram HTTP ${res.status}`,
          };
        }
        return { status: 'ok' as const };
      },
    );
  } catch (err) {
    return {
      status: 'unreachable',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

// Reeve's three kill conditions per Wave 3 plan. Manual-fire only in
// V1 since Reeve is TS and predicates need to be LOCAL CALLABLES on the
// scram side. When ADR-002 (HTTP trigger-URL predicates) lands, these
// graduate to auto_fire.
export const REEVE_KILL_CONDITIONS: readonly ScramCondition[] = [
  {
    id: 'reeve.cross-tenant-lateral-movement',
    registered_by: 'reeve',
    action: 'tenant-quarantine',
    description:
      'A tenant_id mismatch between the active session and a row being read or written. Indicates either a bug in withTenant() or active exfiltration; quarantine the tenant immediately.',
    auto_fire: false, // V2: ADR-002 HTTP trigger-URL predicate
  },
  {
    id: 'reeve.audit-chain-integrity-break',
    registered_by: 'reeve',
    action: 'global-readonly',
    description:
      'events.this_hash != sha256(events.prev_hash || row payload) for any row. Indicates audit-log tampering; flip the system to readonly while a human investigates.',
    auto_fire: false,
    requires_two_person: true,
  },
  {
    id: 'reeve.emergency-readonly-on-pg-down',
    registered_by: 'reeve',
    action: 'global-readonly',
    description:
      "Postgres unreachable for more than 60 seconds. Reeve can't write events without pg; serve reads from cache, refuse mutations.",
    auto_fire: false,
    requires_two_person: true,
  },
];

export async function registerReeveKillConditions(): Promise<void> {
  for (const condition of REEVE_KILL_CONDITIONS) {
    const result = await registerScramCondition(condition);
    if (result.status === 'ok') {
      logger.info({ condition_id: condition.id }, 'scram.condition_registered');
    } else {
      logger.warn(
        { condition_id: condition.id, reason: result.reason },
        'scram.condition_registration_failed',
      );
    }
  }
}
