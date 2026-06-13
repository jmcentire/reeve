import type { OperatorId, OperatorRole, TenantId } from './types.js';

export type AgentPrivilegeClass = 'doer' | 'pa' | 'configurator' | 'coder';

export type AgentDirectability = 'system' | 'subsystem' | 'principal_only';

export type AgentHat = 'operations' | 'finance' | 'admin';

export const AGENT_HATS: readonly AgentHat[] = ['operations', 'finance', 'admin'] as const;

export type DataScope =
  | 'public_business_profile'
  | 'customer_profile'
  | 'customer_messages'
  | 'team_operations'
  | 'financial_summary'
  | 'financial_records'
  | 'policy_state'
  | 'admin_controls';

export const DATA_SCOPES: readonly DataScope[] = [
  'public_business_profile',
  'customer_profile',
  'customer_messages',
  'team_operations',
  'financial_summary',
  'financial_records',
  'policy_state',
  'admin_controls',
] as const;

export type RedactionPolicy = 'none' | 'summary' | 'status_only' | 'counts_only';

export const REDACTION_POLICIES: readonly RedactionPolicy[] = [
  'none',
  'summary',
  'status_only',
  'counts_only',
] as const;

export interface SourceRef {
  readonly kind: string;
  readonly id: string;
  readonly label?: string;
}

export interface ContextCapsule {
  readonly id?: string;
  readonly tenantId: TenantId;
  readonly ownerOperatorId: OperatorId;
  readonly dataScope: DataScope;
  readonly originHat: AgentHat;
  readonly allowedRecipientHats: readonly AgentHat[];
  readonly redactionPolicy: RedactionPolicy;
  readonly content: Readonly<Record<string, unknown>>;
  readonly sourceRefs: readonly SourceRef[];
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly reauthAfter: Date;
}

export interface TenantPrivilegeConfig {
  readonly capsuleTtlMsByScope: Readonly<Partial<Record<DataScope, number>>>;
  readonly reauthMsByScope: Readonly<Partial<Record<DataScope, number>>>;
  readonly redactionByScope: Readonly<Partial<Record<DataScope, RedactionPolicy>>>;
  readonly longRunningActionThresholdMs: number;
}

const MINUTE = 60_000;

export const DEFAULT_PRIVILEGE_CONFIG: TenantPrivilegeConfig = {
  capsuleTtlMsByScope: {
    public_business_profile: 60 * MINUTE,
    customer_profile: 30 * MINUTE,
    customer_messages: 15 * MINUTE,
    team_operations: 30 * MINUTE,
    financial_summary: 10 * MINUTE,
    financial_records: 5 * MINUTE,
    policy_state: 10 * MINUTE,
    admin_controls: 2 * MINUTE,
  },
  reauthMsByScope: {
    public_business_profile: 60 * MINUTE,
    customer_profile: 20 * MINUTE,
    customer_messages: 10 * MINUTE,
    team_operations: 20 * MINUTE,
    financial_summary: 5 * MINUTE,
    financial_records: 2 * MINUTE,
    policy_state: 5 * MINUTE,
    admin_controls: 1 * MINUTE,
  },
  redactionByScope: {
    public_business_profile: 'none',
    customer_profile: 'summary',
    customer_messages: 'summary',
    team_operations: 'summary',
    financial_summary: 'status_only',
    financial_records: 'summary',
    policy_state: 'summary',
    admin_controls: 'status_only',
  },
  longRunningActionThresholdMs: 3_000,
};

export function mergePrivilegeConfig(
  override: Partial<TenantPrivilegeConfig> | null | undefined,
): TenantPrivilegeConfig {
  if (!override) return DEFAULT_PRIVILEGE_CONFIG;
  return {
    capsuleTtlMsByScope: {
      ...DEFAULT_PRIVILEGE_CONFIG.capsuleTtlMsByScope,
      ...(override.capsuleTtlMsByScope ?? {}),
    },
    reauthMsByScope: {
      ...DEFAULT_PRIVILEGE_CONFIG.reauthMsByScope,
      ...(override.reauthMsByScope ?? {}),
    },
    redactionByScope: {
      ...DEFAULT_PRIVILEGE_CONFIG.redactionByScope,
      ...(override.redactionByScope ?? {}),
    },
    longRunningActionThresholdMs:
      override.longRunningActionThresholdMs ??
      DEFAULT_PRIVILEGE_CONFIG.longRunningActionThresholdMs,
  };
}

export function parseAgentHat(value: unknown): AgentHat | null {
  return typeof value === 'string' && (AGENT_HATS as readonly string[]).includes(value)
    ? (value as AgentHat)
    : null;
}

export function parseDataScope(value: unknown): DataScope | null {
  return typeof value === 'string' && (DATA_SCOPES as readonly string[]).includes(value)
    ? (value as DataScope)
    : null;
}

export function parseRedactionPolicy(value: unknown): RedactionPolicy | null {
  return typeof value === 'string' && (REDACTION_POLICIES as readonly string[]).includes(value)
    ? (value as RedactionPolicy)
    : null;
}

export function dataScopesForOperatorRole(role: OperatorRole): readonly DataScope[] {
  switch (role) {
    case 'owner':
      return DATA_SCOPES;
    case 'journeyman':
      return [
        'public_business_profile',
        'customer_profile',
        'customer_messages',
        'team_operations',
      ];
    case 'apprentice':
      return [
        'public_business_profile',
        'customer_profile',
        'customer_messages',
        'team_operations',
      ];
    case 'bookkeeper':
      return [
        'public_business_profile',
        'customer_profile',
        'financial_summary',
        'financial_records',
      ];
    case 'read_only':
      return [
        'public_business_profile',
        'customer_profile',
        'team_operations',
        'financial_summary',
        'financial_records',
        'policy_state',
      ];
  }
}

export function defaultDataScopesForHat(hat: AgentHat): readonly DataScope[] {
  switch (hat) {
    case 'operations':
      return [
        'public_business_profile',
        'customer_profile',
        'customer_messages',
        'team_operations',
      ];
    case 'finance':
      return [
        'public_business_profile',
        'customer_profile',
        'financial_summary',
        'financial_records',
      ];
    case 'admin':
      return ['public_business_profile', 'policy_state', 'admin_controls'];
  }
}

export function canOperatorAccessDataScope(role: OperatorRole, scope: DataScope): boolean {
  return dataScopesForOperatorRole(role).includes(scope);
}

export function canGrantDataAccess(role: OperatorRole, scope: DataScope): boolean {
  switch (role) {
    case 'owner':
      return true;
    case 'journeyman':
      return (
        scope === 'customer_profile' || scope === 'customer_messages' || scope === 'team_operations'
      );
    case 'bookkeeper':
      return scope === 'financial_summary' || scope === 'financial_records';
    case 'apprentice':
    case 'read_only':
      return false;
  }
}

export function canGrantAnyDataAccess(role: OperatorRole): boolean {
  return DATA_SCOPES.some((scope) => canGrantDataAccess(role, scope));
}

export function canOperatorUseHat(role: OperatorRole, hat: AgentHat): boolean {
  switch (hat) {
    case 'operations':
      return role !== 'read_only';
    case 'finance':
      return role === 'owner' || role === 'bookkeeper';
    case 'admin':
      return role === 'owner';
  }
}

export function capsuleRequiresReauth(capsule: ContextCapsule, now: Date): boolean {
  return (
    now.getTime() >= capsule.reauthAfter.getTime() && now.getTime() < capsule.expiresAt.getTime()
  );
}

export function capsuleIsExpired(capsule: ContextCapsule, now: Date): boolean {
  return now.getTime() >= capsule.expiresAt.getTime();
}

export type CapsuleAvailability = 'usable' | 'reauth_required' | 'expired' | 'not_allowed';

export function capsuleAvailabilityForHat(
  capsule: ContextCapsule,
  hat: AgentHat,
  now: Date,
): CapsuleAvailability {
  if (capsuleIsExpired(capsule, now)) return 'expired';
  if (!capsule.allowedRecipientHats.includes(hat)) return 'not_allowed';
  if (capsuleRequiresReauth(capsule, now)) return 'reauth_required';
  return 'usable';
}

export interface ScrubContextArgs {
  readonly capsules: readonly ContextCapsule[];
  readonly targetHat: AgentHat;
  readonly operatorRole: OperatorRole;
  readonly now: Date;
  readonly includeReauthRequired?: boolean;
}

export function scrubContextForHat(args: ScrubContextArgs): readonly ContextCapsule[] {
  return args.capsules.filter((capsule) => {
    if (!canOperatorAccessDataScope(args.operatorRole, capsule.dataScope)) return false;
    const availability = capsuleAvailabilityForHat(capsule, args.targetHat, args.now);
    if (availability === 'usable') return true;
    return args.includeReauthRequired === true && availability === 'reauth_required';
  });
}

export interface CreateContextCapsuleArgs {
  readonly tenantId: TenantId;
  readonly ownerOperatorId: OperatorId;
  readonly dataScope: DataScope;
  readonly originHat: AgentHat;
  readonly allowedRecipientHats: readonly AgentHat[];
  readonly content: Readonly<Record<string, unknown>>;
  readonly sourceRefs?: readonly SourceRef[];
  readonly redactionPolicy?: RedactionPolicy;
  readonly now?: Date;
  readonly ttlMs?: number;
  readonly reauthMs?: number;
  readonly config?: Partial<TenantPrivilegeConfig> | null;
}

export function createContextCapsule(args: CreateContextCapsuleArgs): ContextCapsule {
  const now = args.now ?? new Date();
  const config = mergePrivilegeConfig(args.config);
  const ttlMs = args.ttlMs ?? config.capsuleTtlMsByScope[args.dataScope] ?? 5 * MINUTE;
  const reauthMs = args.reauthMs ?? config.reauthMsByScope[args.dataScope] ?? ttlMs;
  const redactionPolicy =
    args.redactionPolicy ?? config.redactionByScope[args.dataScope] ?? 'summary';
  return {
    tenantId: args.tenantId,
    ownerOperatorId: args.ownerOperatorId,
    dataScope: args.dataScope,
    originHat: args.originHat,
    allowedRecipientHats: [...new Set(args.allowedRecipientHats)],
    redactionPolicy,
    content: args.content,
    sourceRefs: args.sourceRefs ?? [],
    createdAt: now,
    expiresAt: new Date(now.getTime() + Math.max(ttlMs, 1)),
    reauthAfter: new Date(now.getTime() + Math.max(Math.min(reauthMs, ttlMs), 1)),
  };
}

export interface AccessRequestPayload {
  readonly requestedScope: DataScope;
  readonly requestedByHat: AgentHat;
  readonly requestedForHat: AgentHat;
  readonly reason: string;
  readonly intendedAction: string;
  readonly ttlMs: number;
  readonly reauthMs: number;
  readonly redactionPolicy: RedactionPolicy;
  readonly sourceRefs: readonly SourceRef[];
  readonly content?: Readonly<Record<string, unknown>>;
}

export interface BuildAccessRequestPayloadArgs {
  readonly requestedScope: DataScope;
  readonly requestedByHat: AgentHat;
  readonly requestedForHat: AgentHat;
  readonly reason: string;
  readonly intendedAction: string;
  readonly ttlMs?: number;
  readonly reauthMs?: number;
  readonly redactionPolicy?: RedactionPolicy;
  readonly sourceRefs?: readonly SourceRef[];
  readonly content?: Readonly<Record<string, unknown>>;
  readonly config?: Partial<TenantPrivilegeConfig> | null;
}

export function buildAccessRequestPayload(
  args: BuildAccessRequestPayloadArgs,
): AccessRequestPayload {
  const config = mergePrivilegeConfig(args.config);
  const ttlMs = args.ttlMs ?? config.capsuleTtlMsByScope[args.requestedScope] ?? 5 * MINUTE;
  const reauthMs = args.reauthMs ?? config.reauthMsByScope[args.requestedScope] ?? ttlMs;
  const redactionPolicy =
    args.redactionPolicy ?? config.redactionByScope[args.requestedScope] ?? 'summary';
  return {
    requestedScope: args.requestedScope,
    requestedByHat: args.requestedByHat,
    requestedForHat: args.requestedForHat,
    reason: args.reason,
    intendedAction: args.intendedAction,
    ttlMs,
    reauthMs: Math.min(reauthMs, ttlMs),
    redactionPolicy,
    sourceRefs: args.sourceRefs ?? [],
    ...(args.content ? { content: args.content } : {}),
  };
}

export function sourceRefsSummary(sourceRefs: readonly SourceRef[]): string {
  if (sourceRefs.length === 0) return 'no cited sources';
  return sourceRefs.map((ref) => ref.label ?? `${ref.kind}:${ref.id}`).join(', ');
}
