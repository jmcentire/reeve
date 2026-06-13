import {
  type AgentHat,
  DEFAULT_PRIVILEGE_CONFIG,
  type DataScope,
  type SourceRef,
  sourceRefsSummary,
} from '../domain/privilege-context.js';

export type ActionHookPhase = 'pre' | 'progress' | 'post';

export interface ActionHookSpec {
  readonly phase: ActionHookPhase;
  readonly expectedDurationMs?: number;
  readonly dataScopes?: readonly DataScope[];
}

export interface ActionHookMessage {
  readonly phase: ActionHookPhase;
  readonly content: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface OperatorToolHookSpec {
  readonly toolName: string;
  readonly expectedDurationMs: number;
  readonly dataScopes: readonly DataScope[];
  readonly label: string;
}

const OPERATOR_TOOL_HOOKS: ReadonlyMap<string, OperatorToolHookSpec> = new Map([
  [
    'refresh_pricing_scrape',
    {
      toolName: 'refresh_pricing_scrape',
      expectedDurationMs: 15_000,
      dataScopes: ['public_business_profile', 'financial_summary'],
      label: 'refresh pricing from your website',
    },
  ],
]);

export function hookSpecForOperatorTool(toolName: string): OperatorToolHookSpec | null {
  return OPERATOR_TOOL_HOOKS.get(toolName) ?? null;
}

export function shouldEmitPreActionHook(
  toolName: string,
  thresholdMs = DEFAULT_PRIVILEGE_CONFIG.longRunningActionThresholdMs,
): boolean {
  const spec = hookSpecForOperatorTool(toolName);
  if (!spec) return false;
  return spec.expectedDurationMs >= thresholdMs;
}

export interface RenderPreActionHookArgs {
  readonly toolName: string;
  readonly activeHat: AgentHat | null;
  readonly thresholdMs?: number;
}

export function renderPreActionHook(args: RenderPreActionHookArgs): ActionHookMessage | null {
  const spec = hookSpecForOperatorTool(args.toolName);
  if (!spec) return null;
  const thresholdMs = args.thresholdMs ?? DEFAULT_PRIVILEGE_CONFIG.longRunningActionThresholdMs;
  if (spec.expectedDurationMs < thresholdMs) return null;
  const hat = args.activeHat ?? 'current';
  return {
    phase: 'pre',
    content: `Starting ${spec.label}. Active hat: ${hat}. I’ll update you when it’s queued or blocked.`,
    payload: {
      kind: 'action_hook',
      phase: 'pre',
      toolName: spec.toolName,
      expectedDurationMs: spec.expectedDurationMs,
      dataScopes: spec.dataScopes,
      activeHat: args.activeHat,
    },
  };
}

export interface RenderPostActionHookArgs {
  readonly toolName: string;
  readonly activeHat: AgentHat | null;
  readonly outcome: 'queued' | 'completed' | 'blocked' | 'failed';
  readonly sourceRefs?: readonly SourceRef[];
  readonly actionId?: string | null;
}

export function renderPostActionHook(args: RenderPostActionHookArgs): ActionHookMessage | null {
  const spec = hookSpecForOperatorTool(args.toolName);
  if (!spec) return null;
  const citations = sourceRefsSummary(args.sourceRefs ?? []);
  return {
    phase: 'post',
    content: `${spec.label} ${args.outcome}. Sources: ${citations}.`,
    payload: {
      kind: 'action_hook',
      phase: 'post',
      toolName: spec.toolName,
      outcome: args.outcome,
      activeHat: args.activeHat,
      sourceRefs: args.sourceRefs ?? [],
      actionId: args.actionId ?? null,
    },
  };
}
