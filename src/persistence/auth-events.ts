// Append-only audit log for authentication-flow events. Distinct from the
// per-tenant `events` table because auth flows occur outside any tenant
// context (signup, login attempts to unknown emails, magic-link issuance
// to unverified addresses).

import type { OperatorId, TenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';

export interface AppendAuthEventArgs {
  readonly eventType: string;
  readonly actor: string;
  readonly email?: string | null;
  readonly operatorId?: OperatorId | null;
  readonly tenantId?: TenantId | null;
  readonly correlationId?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly payload?: Record<string, unknown>;
}

export async function appendAuthEvent(args: AppendAuthEventArgs): Promise<void> {
  await getAuthPool().query(
    `INSERT INTO auth_events
        (event_type, actor, email, operator_id, tenant_id,
         correlation_id, ip_address, user_agent, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      args.eventType,
      args.actor,
      args.email ?? null,
      args.operatorId ?? null,
      args.tenantId ?? null,
      args.correlationId ?? null,
      args.ipAddress ?? null,
      args.userAgent ?? null,
      JSON.stringify(args.payload ?? {}),
    ],
  );
}
