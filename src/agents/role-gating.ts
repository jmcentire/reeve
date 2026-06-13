// Role-based tool filtering for agent runs (B2B essentials slice #1).
//
// What this exists for: agent tool lists today are static — every operator
// who talks to an agent sees the same `tools: AgentTool[]`, regardless of
// the operator's role. The role-gating that exists is prompt-level prose
// ("Only the tenant's owner role can propose policy changes") which is
// model-side guidance an LLM can be talked around. This module makes the
// gate hard: the model receives only the tools its role is permitted to
// call, and a dispatcher-side check rejects out-of-scope calls if a
// jailbreak somehow names a tool that isn't in the filtered list.
//
// Designed agent-agnostically. The operator agent uses it today; the
// scheduler, logistics, and the upcoming business-analyst agent will
// reuse the same pattern. Add a new gate to ToolGateName when a new
// kind of permission boundary is needed; the predicates this module
// consults all live in `src/domain/operator-authority.ts`.

import {
  canProposeFinancialActions,
  canProposePolicyChanges,
  canProposeWorkActions,
  canRequestDataAccess,
  canSeeCustomerMessages,
  canSeeFinancials,
} from '../domain/operator-authority.js';
import type { OperatorRole } from '../domain/types.js';
import type { AgentTool } from './runtime.js';

// The set of permission gates a tool may declare. Each one maps to a
// pure predicate over OperatorRole. `always_available` exists for
// tools that don't fit any category (team-data lookups, generic
// renderers) — the explicit name is preferable to magic-string-ing
// "no gate" because it forces a contributor to think about whether
// a new tool is *really* unrestricted.
export type ToolGateName =
  | 'always_available'
  | 'see_customer_messages'
  | 'see_financials'
  | 'propose_work'
  | 'propose_financial'
  | 'propose_policy'
  | 'request_data_access';

// A tool list's gate map: keyed by tool name, values are the gate to
// consult. Tool names not in the map default to `always_available`.
// Read-only by construction; declared at module load alongside the
// tool list it governs.
export type ToolGateMap = ReadonlyMap<string, ToolGateName>;

// Returns the subset of `tools` the role is permitted to call. The
// model only sees this filtered list; tools the role can't call
// don't appear in its tool-use options at all. This is the primary
// gate — no prompt jailbreak can convince the model to call a tool
// it never received.
export function filterToolsForRole(
  tools: readonly AgentTool[],
  gates: ToolGateMap,
  role: OperatorRole,
): readonly AgentTool[] {
  return tools.filter((tool) => isToolAllowedForRole(tool.name, gates, role));
}

// Defense-in-depth check used by the dispatcher: after the model returns
// a tool_use, verify the named tool is in the role's allowed list before
// running it. Catches the residual case where a model somehow names a
// tool not in its prompt's tool list (Anthropic SDK-side bugs, prompt-
// injection that leaks tool names from tool descriptions, etc.).
//
// Returns true when the tool is allowed for the role. Caller decides
// what to do on false (typically: log + reject + chat-turn explaining).
export function isToolAllowedForRole(
  toolName: string,
  gates: ToolGateMap,
  role: OperatorRole,
): boolean {
  const gate = gates.get(toolName) ?? 'always_available';
  switch (gate) {
    case 'always_available':
      return true;
    case 'see_customer_messages':
      return canSeeCustomerMessages(role);
    case 'see_financials':
      return canSeeFinancials(role);
    case 'propose_work':
      return canProposeWorkActions(role);
    case 'propose_financial':
      return canProposeFinancialActions(role);
    case 'propose_policy':
      return canProposePolicyChanges(role);
    case 'request_data_access':
      return canRequestDataAccess(role);
  }
}
