import {
  type AgentHat,
  type ContextCapsule,
  type DataScope,
  type RedactionPolicy,
  type SourceRef,
  createContextCapsule,
  parseAgentHat,
  parseDataScope,
  parseRedactionPolicy,
} from '../domain/privilege-context.js';
import type { OperatorId, TenantId } from '../domain/types.js';
import type { Action, ActionId } from './actions.js';
import { withTenant } from './tenant-context.js';

declare const capsuleBrand: unique symbol;
export type ContextCapsuleId = string & { readonly [capsuleBrand]: 'ContextCapsuleId' };
export const contextCapsuleId = (s: string): ContextCapsuleId => s as ContextCapsuleId;

export interface StoredContextCapsule extends ContextCapsule {
  readonly id: ContextCapsuleId;
  readonly createdByActionId: ActionId | null;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly owner_operator_id: string;
  readonly data_scope: string;
  readonly origin_hat: string;
  readonly allowed_recipient_hats: string[];
  readonly redaction_policy: string;
  readonly content: Record<string, unknown>;
  readonly source_refs: unknown;
  readonly created_by_action_id: string | null;
  readonly expires_at: Date;
  readonly reauth_after: Date;
  readonly created_at: Date;
}

const CAPSULE_COLUMNS = `id, tenant_id, owner_operator_id, data_scope, origin_hat,
        allowed_recipient_hats, redaction_policy, content, source_refs,
        created_by_action_id, expires_at, reauth_after, created_at`;

function rowToCapsule(row: Row): StoredContextCapsule {
  const dataScope = parseDataScope(row.data_scope);
  const originHat = parseAgentHat(row.origin_hat);
  const redactionPolicy = parseRedactionPolicy(row.redaction_policy);
  if (!dataScope)
    throw new Error(`operator_context_capsules: invalid data_scope ${row.data_scope}`);
  if (!originHat)
    throw new Error(`operator_context_capsules: invalid origin_hat ${row.origin_hat}`);
  if (!redactionPolicy) {
    throw new Error(`operator_context_capsules: invalid redaction_policy ${row.redaction_policy}`);
  }
  return {
    id: contextCapsuleId(row.id),
    tenantId: row.tenant_id as TenantId,
    ownerOperatorId: row.owner_operator_id as OperatorId,
    dataScope,
    originHat,
    allowedRecipientHats: row.allowed_recipient_hats
      .map(parseAgentHat)
      .filter((hat): hat is AgentHat => hat !== null),
    redactionPolicy,
    content: row.content,
    sourceRefs: normalizeSourceRefs(row.source_refs),
    createdByActionId: row.created_by_action_id ? (row.created_by_action_id as ActionId) : null,
    expiresAt: row.expires_at,
    reauthAfter: row.reauth_after,
    createdAt: row.created_at,
  };
}

export interface CreateOperatorContextCapsuleArgs {
  readonly ownerOperatorId: OperatorId;
  readonly dataScope: DataScope;
  readonly originHat: AgentHat;
  readonly allowedRecipientHats: readonly AgentHat[];
  readonly redactionPolicy: RedactionPolicy;
  readonly content: Readonly<Record<string, unknown>>;
  readonly sourceRefs?: readonly SourceRef[];
  readonly createdByActionId?: ActionId | null;
  readonly now?: Date;
  readonly ttlMs?: number;
  readonly reauthMs?: number;
}

export async function createOperatorContextCapsule(
  tenantId: TenantId,
  args: CreateOperatorContextCapsuleArgs,
): Promise<StoredContextCapsule> {
  const capsule = createContextCapsule({
    tenantId,
    ownerOperatorId: args.ownerOperatorId,
    dataScope: args.dataScope,
    originHat: args.originHat,
    allowedRecipientHats: args.allowedRecipientHats,
    content: args.content,
    redactionPolicy: args.redactionPolicy,
    ...(args.sourceRefs !== undefined ? { sourceRefs: args.sourceRefs } : {}),
    ...(args.now !== undefined ? { now: args.now } : {}),
    ...(args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : {}),
    ...(args.reauthMs !== undefined ? { reauthMs: args.reauthMs } : {}),
  });
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO operator_context_capsules (
          tenant_id, owner_operator_id, data_scope, origin_hat,
          allowed_recipient_hats, redaction_policy, content, source_refs,
          created_by_action_id, expires_at, reauth_after, created_at
        )
       VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, $11, $12)
       RETURNING ${CAPSULE_COLUMNS}`,
      [
        tenantId,
        args.ownerOperatorId,
        capsule.dataScope,
        capsule.originHat,
        capsule.allowedRecipientHats,
        capsule.redactionPolicy,
        capsule.content,
        JSON.stringify(capsule.sourceRefs),
        args.createdByActionId ?? null,
        capsule.expiresAt,
        capsule.reauthAfter,
        capsule.createdAt,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('createOperatorContextCapsule returned no row');
    return rowToCapsule(row);
  });
}

export interface ListActiveCapsulesOptions {
  readonly recipientHat?: AgentHat;
  readonly now?: Date;
  readonly includeReauthRequired?: boolean;
}

export async function listActiveOperatorContextCapsules(
  tenantId: TenantId,
  ownerOperatorId: OperatorId,
  options: ListActiveCapsulesOptions = {},
): Promise<readonly StoredContextCapsule[]> {
  const now = options.now ?? new Date();
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${CAPSULE_COLUMNS}
         FROM operator_context_capsules
        WHERE owner_operator_id = $1
          AND expires_at > $2
          AND ($3::text IS NULL OR $3 = ANY(allowed_recipient_hats))
        ORDER BY created_at DESC
        LIMIT 50`,
      [ownerOperatorId, now, options.recipientHat ?? null],
    );
    return result.rows.map(rowToCapsule).filter((capsule) => {
      if (options.includeReauthRequired) return true;
      return capsule.reauthAfter.getTime() > now.getTime();
    });
  });
}

export async function createCapsuleFromAccessRequestAction(
  action: Action,
): Promise<StoredContextCapsule> {
  const payload = (action.payloadFinal ?? action.payload) as Record<string, unknown>;
  if (!action.operatorId) {
    throw new Error(`access_request ${action.id} cannot create a capsule without operator_id`);
  }
  const dataScope = parseDataScope(payload.requestedScope);
  const originHat = parseAgentHat(payload.requestedByHat);
  const recipientHat = parseAgentHat(payload.requestedForHat);
  const redactionPolicy = parseRedactionPolicy(payload.redactionPolicy) ?? 'summary';
  if (!dataScope) throw new Error(`access_request ${action.id} missing requestedScope`);
  if (!originHat) throw new Error(`access_request ${action.id} missing requestedByHat`);
  if (!recipientHat) throw new Error(`access_request ${action.id} missing requestedForHat`);
  const ttlMs = readPositiveNumber(payload.ttlMs);
  const reauthMs = readPositiveNumber(payload.reauthMs);
  const content = readObject(payload.content) ?? {
    kind: 'approved_access',
    reason: typeof payload.reason === 'string' ? payload.reason : 'approved access request',
    intendedAction:
      typeof payload.intendedAction === 'string' ? payload.intendedAction : 'unspecified',
  };
  return createOperatorContextCapsule(action.tenantId, {
    ownerOperatorId: action.operatorId,
    dataScope,
    originHat,
    allowedRecipientHats: [recipientHat],
    redactionPolicy,
    content,
    sourceRefs: normalizeSourceRefs(payload.sourceRefs),
    createdByActionId: action.id,
    ...(ttlMs !== null ? { ttlMs } : {}),
    ...(reauthMs !== null ? { reauthMs } : {}),
  });
}

function normalizeSourceRefs(value: unknown): readonly SourceRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): SourceRef[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.kind !== 'string' || typeof record.id !== 'string') return [];
    return [
      {
        kind: record.kind,
        id: record.id,
        ...(typeof record.label === 'string' ? { label: record.label } : {}),
      },
    ];
  });
}

function readObject(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}
