// Operator-facing agent. Synchronous (the operator is waiting): the
// operator types a message, this runs, the response appears. No queueing.
//
// v0 capabilities are read-only: the agent can look up a customer by
// name/email and surface their recent timeline. Mutating tools
// (configuration, action proposals) arrive in 6b/6c and route through
// the hypervisor like any other agent action.
//
// Tool-use loop: the agent may call multiple tools across turns. We cap
// at MAX_TURNS so a malformed loop can't burn unbounded tokens.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { type JobMatchInput, rankCandidates } from '../domain/job-routing.js';
import { canProposePolicyChanges } from '../domain/operator-authority.js';
import {
  type AgentHat,
  type ContextCapsule,
  buildAccessRequestPayload,
  canOperatorUseHat,
  defaultDataScopesForHat,
  parseAgentHat,
  parseDataScope,
  parseRedactionPolicy,
  scrubContextForHat,
} from '../domain/privilege-context.js';
import {
  type CatalogActionSpec,
  type CatalogToolSpec,
  registerRole,
} from '../domain/role-catalog.js';
import type { CustomerId, OperatorId, OperatorRole, TenantId } from '../domain/types.js';
import {
  type ReviewClass,
  classifyAction,
  decideWithPolicies,
  getCurrentPhase,
  knownPolicyKeys,
  policyRationaleFields,
  validatePolicyValue,
} from '../hypervisor/index.js';
import type { PricingBootstrapEnqueue } from '../jobs/pricing-bootstrap-from-onboarding.js';
import { logger } from '../observability/logger.js';
import { withPactKey } from '../observability/sentinel.js';
import { type ActionId, createAction } from '../persistence/actions.js';
import { getConversationTimeline } from '../persistence/conversation-timeline.js';
import { findCustomerByEmail } from '../persistence/customer-emails.js';
import { type CustomerProfile, getCustomerProfile } from '../persistence/customer-profile.js';
import { listCustomers } from '../persistence/customers.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../persistence/operator-chat.js';
import { listActiveOperatorsByRole } from '../persistence/operators.js';
import { getOnboardingState } from '../persistence/tenant-onboarding.js';
import { getSignet } from '../signet/stub.js';
import { renderPostActionHook, renderPreActionHook } from './action-hooks.js';
import { type ToolGateMap, filterToolsForRole, isToolAllowedForRole } from './role-gating.js';
import type { AgentTool, AgentTransport, AgentTurnResult } from './runtime.js';

const MAX_TURNS = 4; // operator → agent → tool → agent reply
const MAX_TIMELINE_ITEMS = 20;
const FIND_CUSTOMER_LIMIT = 5;

const FIND_CUSTOMER_TOOL: AgentTool = {
  name: 'find_customer_by_query',
  description:
    'Look up customers in the operator’s tenant whose email or display name matches the query. Returns up to 5 candidates with their id, displayName, and primary email.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Substring of email or display name to match.' },
    },
    required: ['query'],
  },
};

const GET_TIMELINE_TOOL: AgentTool = {
  name: 'get_customer_timeline',
  description:
    'Return the customer’s recent timeline (messages + calendar events, newest first). Use after find_customer_by_query has identified the right customer.',
  inputSchema: {
    type: 'object',
    properties: {
      customerId: { type: 'string', description: 'The customer id from find_customer_by_query.' },
      limit: { type: 'integer', description: 'Max items to return (default 20).' },
    },
    required: ['customerId'],
  },
};

const RENDER_CUSTOMER_PROFILE_TOOL: AgentTool = {
  name: 'render_customer_profile',
  description:
    "Render a customer-profile card for the operator. Use this when the operator wants to see who a customer is at a glance — contact info, recent activity, total messages. Calling this tool is a final answer; the chat UI renders the card alongside your one-line summary, so don't repeat the data in prose. Only call once you've identified the right customer (via find_customer_by_query if needed).",
  inputSchema: {
    type: 'object',
    properties: {
      customerId: {
        type: 'string',
        description: 'The customer id (e.g. from find_customer_by_query).',
      },
      summary: {
        type: 'string',
        description:
          'One short sentence (≤120 chars) introducing the card. Example: “Bob’s been in touch about a leaking sink.”',
      },
    },
    required: ['customerId', 'summary'],
  },
};

const PROPOSE_POLICY_TOOL: AgentTool = {
  name: 'propose_tenant_policy',
  description:
    'Propose a configuration change for the operator\'s tenant. Use this when the operator says something like "stop booking Sundays", "don\'t reply to anyone with @spam.example", or otherwise asks reeve to change a default behavior. Calling this tool queues a set_tenant_policy action for the operator to approve in the review queue — it does NOT take effect immediately. Return your one-line summary in the `summary` argument.',
  inputSchema: {
    type: 'object',
    properties: {
      key: {
        type: 'string',
        description:
          'A short, snake_case key for the policy. Example: "no_sundays". Use an existing key when the operator is updating an existing policy; otherwise pick a clear new one.',
      },
      value: {
        type: 'object',
        description:
          'Structured value for the policy. Shape depends on the key. For boolean toggles, use {"enabled": true} or {"enabled": false}.',
      },
      summary: {
        type: 'string',
        description:
          'One short sentence the operator will see in chat: what you are queuing for their approval. Example: "I queued a policy: no Sunday bookings. Approve in the review queue when ready."',
      },
      notes: {
        type: 'string',
        description:
          'Optional free-text annotation that will be saved with the policy when it is approved. Helpful when the policy has any nuance the operator might want to reread later.',
      },
    },
    required: ['key', 'value', 'summary'],
  },
};

const REQUEST_DATA_ACCESS_TOOL: AgentTool = {
  name: 'request_data_access',
  description:
    'Queue an access_request when the active hat needs data outside its current data scope. Approval creates a bounded context capsule, not a permanent role upgrade. Use this instead of guessing or asking another hat to leak raw data.',
  inputSchema: {
    type: 'object',
    properties: {
      requestedScope: {
        type: 'string',
        enum: [
          'public_business_profile',
          'customer_profile',
          'customer_messages',
          'team_operations',
          'financial_summary',
          'financial_records',
          'policy_state',
          'admin_controls',
        ],
        description: 'The data scope needed to complete the current task.',
      },
      requestedForHat: {
        type: 'string',
        enum: ['operations', 'finance', 'admin'],
        description: 'The active hat that should receive the bounded capsule after approval.',
      },
      reason: {
        type: 'string',
        description: 'Why this data is required. Keep it specific and auditable.',
      },
      intendedAction: {
        type: 'string',
        description: 'The task this data would unblock, e.g. "draft payment-aware booking reply".',
      },
      ttlMinutes: {
        type: 'number',
        description: 'Optional requested retention window in minutes.',
      },
      reauthMinutes: {
        type: 'number',
        description: 'Optional requested re-auth window in minutes.',
      },
      redactionPolicy: {
        type: 'string',
        enum: ['none', 'summary', 'status_only', 'counts_only'],
        description: 'How much detail the receiving hat should see.',
      },
    },
    required: ['requestedScope', 'requestedForHat', 'reason', 'intendedAction'],
  },
};

const REFRESH_PRICING_SCRAPE_TOOL: AgentTool = {
  name: 'refresh_pricing_scrape',
  description:
    "Re-read the operator's website for current pricing. Use when the operator says they updated their site, asks Reeve to refresh pricing, or you suspect the model is stale (older than ~30 days). The scrape runs in the background; a propose_pricing_model action lands in the review queue when the agent extracts something. Requires an enqueueScrape function to be configured (production has it; dev/test fall back to inline). The current website URL is read from onboarding step_data — if onboarding didn't capture one, the tool refuses politely.",
  inputSchema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Be concrete about what happens next. Example: "Reading acme.example.com now — I\'ll surface the new pricing in your queue when I\'m done."',
      },
    },
    required: ['summary'],
  },
};

// Logistics-as-tool. v0.5 keeps Logistics inside the operator-facing
// agent (one chat surface) rather than spinning up a separate role; the
// kernel below ranks technicians for a job using their skill profiles.
// When inbound job volume justifies a dedicated agent role, this tool's
// internals lift into a Logistics agent unchanged.
const FIND_ELIGIBLE_OPERATORS_TOOL: AgentTool = {
  name: 'find_eligible_operators',
  description:
    "Rank the tenant's technicians for a piece of work. Use when the operator asks who should take a job, who's available for a category, or who fits a particular request. Returns ranked candidates with reasons; the operator decides who gets the work — this tool only proposes the order. The output IS your reply: present the ranking and a short recommendation.",
  inputSchema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          'One short sentence introducing the ranking. Example: "Here is who fits the drain job for tomorrow afternoon."',
      },
      requiredCertifications: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Certifications the job demands (e.g. ["master_plumber_OR"]). Operators missing any are filtered out.',
      },
      requiredCategories: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Job categories the work falls under (e.g. ["drain"]). Operators with no overlap are filtered out unless they declared no categories at all.',
      },
      timeWindowStart: {
        type: 'string',
        description: 'ISO 8601 datetime — start of the time window the job must fit.',
      },
      timeWindowEnd: {
        type: 'string',
        description: 'ISO 8601 datetime — end of the time window the job must fit.',
      },
      durationHours: {
        type: 'number',
        description: 'Estimated work duration in hours. Used for capacity scoring.',
      },
      locationLat: { type: 'number', description: 'Job site latitude (decimal degrees).' },
      locationLng: { type: 'number', description: 'Job site longitude (decimal degrees).' },
    },
    required: ['summary'],
  },
};

const OPERATOR_TOOLS: readonly AgentTool[] = [
  FIND_CUSTOMER_TOOL,
  GET_TIMELINE_TOOL,
  RENDER_CUSTOMER_PROFILE_TOOL,
  PROPOSE_POLICY_TOOL,
  REQUEST_DATA_ACCESS_TOOL,
  FIND_ELIGIBLE_OPERATORS_TOOL,
  REFRESH_PRICING_SCRAPE_TOOL,
];

// Per-tool permission gates. Each entry maps a tool name to the
// predicate the role-gating layer consults before showing the tool to
// the model OR before dispatching its execution. Tool names not in the
// map default to `always_available` — but every tool in OPERATOR_TOOLS
// IS in the map for explicitness; a contributor adding a new tool gets
// a TS-shape signal that the gate is part of the contract.
//
// Categories:
//   - Customer-data lookups + renders → see_customer_messages
//     (bookkeeper / read_only don't see customer PII)
//   - propose_tenant_policy → propose_policy (owner only)
//   - refresh_pricing_scrape → propose_financial (owner + bookkeeper);
//     it kicks off propose_pricing_model which is in
//     FINANCIAL_ACTION_TYPES per src/domain/operator-authority.ts
//   - find_eligible_operators ranks the tenant's own technicians; this
//     is team data, not customer PII or policy or financials. Available
//     to every role.
const OPERATOR_TOOL_GATES: ToolGateMap = new Map([
  [FIND_CUSTOMER_TOOL.name, 'see_customer_messages'],
  [GET_TIMELINE_TOOL.name, 'see_customer_messages'],
  [RENDER_CUSTOMER_PROFILE_TOOL.name, 'see_customer_messages'],
  [PROPOSE_POLICY_TOOL.name, 'propose_policy'],
  [REQUEST_DATA_ACCESS_TOOL.name, 'request_data_access'],
  [FIND_ELIGIBLE_OPERATORS_TOOL.name, 'always_available'],
  [REFRESH_PRICING_SCRAPE_TOOL.name, 'propose_financial'],
]);

const TOOL_HATS: ReadonlyMap<string, readonly AgentHat[]> = new Map([
  [FIND_CUSTOMER_TOOL.name, ['operations']],
  [GET_TIMELINE_TOOL.name, ['operations']],
  [RENDER_CUSTOMER_PROFILE_TOOL.name, ['operations']],
  [PROPOSE_POLICY_TOOL.name, ['admin']],
  [REQUEST_DATA_ACCESS_TOOL.name, ['operations', 'finance', 'admin']],
  [FIND_ELIGIBLE_OPERATORS_TOOL.name, ['operations']],
  [REFRESH_PRICING_SCRAPE_TOOL.name, ['finance']],
]);

// Exposed for tests + future agent surfaces that want to introspect
// what a role can do (e.g., the role-catalog UI page surfacing
// "owner has 6 tools, journeyman has 4"). Not a hot path.
export function operatorToolsForRole(role: OperatorRole): readonly AgentTool[] {
  return filterToolsForRole(OPERATOR_TOOLS, OPERATOR_TOOL_GATES, role);
}

export function operatorToolsForRoleAndHat(
  role: OperatorRole,
  hat: AgentHat,
): readonly AgentTool[] {
  if (!canOperatorUseHat(role, hat)) return [];
  return operatorToolsForRole(role).filter((tool) => isToolAllowedForHat(tool.name, hat));
}

function isToolAllowedForHat(toolName: string, hat: AgentHat): boolean {
  return (TOOL_HATS.get(toolName) ?? ['operations', 'finance', 'admin']).includes(hat);
}

function renderHatPromptAddendum(activeHat: AgentHat, capsules: readonly ContextCapsule[]): string {
  const defaultScopes = defaultDataScopesForHat(activeHat).join(', ');
  const capsuleLines =
    capsules.length === 0
      ? 'No additional context capsules are active.'
      : capsules
          .map((capsule) => {
            const sourceRefs =
              capsule.sourceRefs.length === 0
                ? 'no cited source refs'
                : capsule.sourceRefs.map((ref) => ref.label ?? `${ref.kind}:${ref.id}`).join(', ');
            return `- ${capsule.dataScope} (${capsule.redactionPolicy}); expires ${capsule.expiresAt.toISOString()}; sources: ${sourceRefs}; content: ${JSON.stringify(capsule.content)}`;
          })
          .join('\n');
  return `## Active Hat\nYou are currently in the ${activeHat} hat. Default data scopes: ${defaultScopes}. Use only the tools provided by the runtime. Do not rely on hidden context from another hat.\n\n## Active Context Capsules\n${capsuleLines}`;
}

const READ_TOOL_CATALOG: readonly CatalogToolSpec[] = [
  { kind: 'read', ...FIND_CUSTOMER_TOOL },
  { kind: 'read', ...GET_TIMELINE_TOOL },
  { kind: 'read', ...RENDER_CUSTOMER_PROFILE_TOOL },
  { kind: 'read', ...FIND_ELIGIBLE_OPERATORS_TOOL },
  // refresh_pricing_scrape is action-only (it triggers a job rather
  // than producing text the agent reads back) but is not a hypervisor-
  // gated proposal. Surfacing it as a read tool in the catalog
  // captures that nuance: the operator-facing role can tell the
  // system to do something, but the gated proposals (queued for
  // review) still come through the actions list below.
  { kind: 'read', ...REFRESH_PRICING_SCRAPE_TOOL },
];

const ACTION_CATALOG: readonly CatalogActionSpec[] = [
  {
    kind: 'action',
    type: 'set_tenant_policy',
    reviewClass: 'sensitive',
    category: 'policy',
    dispatch: 'shipper',
    name: PROPOSE_POLICY_TOOL.name,
    description: PROPOSE_POLICY_TOOL.description,
    inputSchema: PROPOSE_POLICY_TOOL.inputSchema,
  },
  {
    kind: 'action',
    type: 'access_request',
    reviewClass: 'sensitive',
    category: 'data_access',
    dispatch: 'shipper',
    hooks: [
      {
        phase: 'post',
        description:
          'On approval, the access request creates a bounded context capsule with expiry, re-auth, redaction, and source refs.',
      },
    ],
    name: REQUEST_DATA_ACCESS_TOOL.name,
    description: REQUEST_DATA_ACCESS_TOOL.description,
    inputSchema: REQUEST_DATA_ACCESS_TOOL.inputSchema,
  },
];

registerRole({
  id: 'operator-facing',
  privilegeClass: 'pa',
  directability: 'subsystem',
  description:
    'Talks with the operator. Synchronous chat for lookups (customers, timeline, eligible technicians) and configuration proposals. Mutating actions go through the same hypervisor as customer-facing roles — the operator approves their own proposals, which is the audit trail. Tool list is filtered per operator role; only owners see the propose_tenant_policy tool.',
  promptPath: 'src/agents/prompts/operator.md',
  tools: READ_TOOL_CATALOG,
  actions: ACTION_CATALOG,
  constraints: [
    {
      description:
        'Tool access is hard-gated per operator role (filterToolsForRole in src/agents/role-gating.ts). The model only receives tools its role is permitted to call; a dispatcher-side re-check rejects out-of-scope tool_use calls as defense in depth. Predicates live in src/domain/operator-authority.ts.',
      enforcement: 'role_permission',
    },
    {
      description:
        'Policy proposals always queue (sensitive baseline) regardless of phase or confidence — operator reviews their own proposal in the queue, which is the audit trail.',
      enforcement: 'phase',
    },
  ],
});

// Tools whose output IS the agent's reply rather than data fed back
// into the next turn. When one is called, the loop stops, the chat UI
// renders the structured payload, and the agent's `summary` argument
// becomes the turn's prose content.
const RENDERING_TOOLS = new Set(['render_customer_profile', 'find_eligible_operators']);

// Tools that propose a queued action via the hypervisor. The agent's
// call terminates the loop; the chat turn carries an action_id pointing
// at the queued proposal so the operator can approve it from the review
// queue (or, in 6c+, inline in the chat).
const PROPOSAL_TOOLS = new Set(['propose_tenant_policy', 'request_data_access']);

// Tools that fire-and-forget a side effect (no view payload, no queued
// action). The agent's call terminates the loop with the summary; the
// background work lands in the review queue when it produces an action.
const ACTION_ONLY_TOOLS = new Set(['refresh_pricing_scrape']);

let cachedPrompt: string | undefined;

async function loadOperatorPrompt(): Promise<string> {
  if (cachedPrompt !== undefined) return cachedPrompt;
  const promptUrl = new URL('./prompts/operator.md', import.meta.url);
  cachedPrompt = await readFile(fileURLToPath(promptUrl), 'utf8');
  return cachedPrompt;
}

export interface RunOperatorTurnArgs {
  readonly transport: AgentTransport;
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly operatorId: OperatorId;
  // Optional pg-boss-backed enqueue used by refresh_pricing_scrape.
  // Falls back to inline runPricingBootstrap when unset (dev/test).
  readonly pricingBootstrapEnqueue?: PricingBootstrapEnqueue;
  // The operator's role is the proposer of any action this turn queues.
  // The hypervisor's classifier escalates apprentice-proposed actions one
  // rung up the strictness ladder; non-apprentice roles are no-ops.
  readonly operatorRole: OperatorRole;
  readonly operatorMessage: string;
  // Optional register-normalized version of operatorMessage. When the
  // caller passes a transmogrifier-rewritten string, the agent sees the
  // normalized version while the chat transcript still records the
  // operator's original phrasing. When absent, the original is used
  // for both. See `src/transmogrifier/normalize.ts` for the rewriter.
  readonly operatorMessageNormalized?: string;
  // Optional system-prompt addendum produced by the register normalizer.
  // Appended to the operator agent's system prompt for this turn so the
  // model knows the user input has been rewritten.
  readonly registerSystemAddendum?: string;
  // Optional active hat supplied by the chat route. When present, the
  // runtime filters tools by both operator role and hat privilege. When
  // omitted, legacy direct test callers get role-only filtering.
  readonly activeHat?: AgentHat;
  readonly hatSwitchNotice?: string;
  readonly contextCapsules?: readonly ContextCapsule[];
}

export interface RunOperatorTurnResult {
  readonly operatorTurn: ChatTurn;
  readonly agentTurn: ChatTurn;
  readonly toolCallsMade: number;
}

export async function runOperatorTurn(args: RunOperatorTurnArgs): Promise<RunOperatorTurnResult> {
  return withPactKey('src_agents_operator', () => runOperatorTurnInner(args));
}

async function runOperatorTurnInner(args: RunOperatorTurnArgs): Promise<RunOperatorTurnResult> {
  const operatorTurn = await appendChatTurn(args.tenantId, {
    operatorId: args.operatorId,
    role: 'operator',
    content: args.operatorMessage,
  });

  const activeHat = args.activeHat ?? null;
  if (activeHat && !canOperatorUseHat(args.operatorRole, activeHat)) {
    await appendChatTurn(args.tenantId, {
      operatorId: args.operatorId,
      role: 'system',
      content: `The ${activeHat} hat is not available to your role (${args.operatorRole}).`,
      payload: { kind: 'hat_switch_denied', requestedHat: activeHat },
    });
    const agentTurn = await appendChatTurn(args.tenantId, {
      operatorId: args.operatorId,
      role: 'agent',
      content: `I can’t switch into the ${activeHat} hat for the ${args.operatorRole} role. Ask the account owner to do that or grant access.`,
      payload: { toolCallsMade: 0, activeHat },
    });
    return { operatorTurn, agentTurn, toolCallsMade: 0 };
  }

  if (args.hatSwitchNotice && activeHat) {
    await appendChatTurn(args.tenantId, {
      operatorId: args.operatorId,
      role: 'system',
      content: args.hatSwitchNotice,
      payload: { kind: 'hat_switch', activeHat },
    });
  }

  const basePrompt = (await loadOperatorPrompt()).replace('{{operator_name}}', args.tenantName);
  const visibleCapsules = activeHat
    ? scrubContextForHat({
        capsules: args.contextCapsules ?? [],
        targetHat: activeHat,
        operatorRole: args.operatorRole,
        now: new Date(),
      })
    : (args.contextCapsules ?? []);
  const promptAddenda = [
    args.registerSystemAddendum,
    activeHat ? renderHatPromptAddendum(activeHat, visibleCapsules) : null,
  ].filter((part): part is string => typeof part === 'string' && part.length > 0);
  const prompt =
    promptAddenda.length > 0 ? `${basePrompt}\n\n${promptAddenda.join('\n\n')}` : basePrompt;

  // Build the conversational context: the most recent N turns including
  // the operator's just-appended message. The agent sees the actual
  // chat history rather than re-deriving it from a single prompt.
  //
  // When the caller has provided a register-normalized version of the
  // current message, swap it in for the most-recent operator turn (the
  // one we just persisted). Older turns stay as-recorded — they were
  // already processed in their original register, and rewriting them
  // retroactively would diverge the agent's view from the operator's.
  const recent = await listChatTurns(args.tenantId, args.operatorId, {
    limit: 20,
    direction: 'asc',
  });
  const normalizedMessage = args.operatorMessageNormalized;
  const transcriptForAgent =
    normalizedMessage && normalizedMessage !== args.operatorMessage
      ? recent.map((t) =>
          t.id === operatorTurn.id
            ? `[${t.role}] ${normalizedMessage}`
            : `[${t.role}] ${t.content}`,
        )
      : recent.map((t) => `[${t.role}] ${t.content}`);
  const transcript = transcriptForAgent.join('\n\n');

  let toolCallsMade = 0;
  let lastAgentText: string | null = null;
  let viewPayload: Readonly<Record<string, unknown>> | null = null;
  let proposedActionId: ActionId | null = null;
  let actionHookPayload: Readonly<Record<string, unknown>> | null = null;
  let userText = transcript;

  // Hard gate: filter the tool list to only those the operator's role
  // is permitted to call. The model never sees tools outside its scope,
  // so most jailbreaks are structurally impossible. The dispatcher
  // check inside the loop is defense in depth.
  const allowedTools = activeHat
    ? operatorToolsForRoleAndHat(args.operatorRole, activeHat)
    : filterToolsForRole(OPERATOR_TOOLS, OPERATOR_TOOL_GATES, args.operatorRole);

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const result: AgentTurnResult = await args.transport.run({
      systemPrompt: prompt,
      userText,
      tools: allowedTools,
    });

    const toolUse = result.toolUses[0];
    if (!toolUse) {
      // Agent produced a reply; we're done.
      lastAgentText = result.text ?? '(no response)';
      break;
    }

    toolCallsMade += 1;

    // Defense in depth: even though the model only saw `allowedTools`,
    // re-check the chosen tool against the gate before dispatching. This
    // catches the residual case where a model somehow names a tool
    // outside its scope (Anthropic SDK leak, prompt-injection naming a
    // tool from a tool description, etc.). Failure terminates the loop
    // with a system chat turn explaining the rejection; the operator
    // sees the message in chat, the security event lands in the warn
    // log for post-mortem.
    if (
      !isToolAllowedForRole(toolUse.toolName, OPERATOR_TOOL_GATES, args.operatorRole) ||
      (activeHat && !isToolAllowedForHat(toolUse.toolName, activeHat))
    ) {
      logger.warn(
        {
          tenantId: args.tenantId,
          operatorId: args.operatorId,
          operatorRole: args.operatorRole,
          activeHat,
          attemptedTool: toolUse.toolName,
        },
        'operator agent: rejected tool call out of role scope',
      );
      await appendChatTurn(args.tenantId, {
        operatorId: args.operatorId,
        role: 'system',
        content: `Tool '${toolUse.toolName}' is not available to your current role/hat (${args.operatorRole}${activeHat ? `/${activeHat}` : ''}); the request was not executed.`,
      });
      lastAgentText = `That request needed a tool I'm not authorized to use for the ${args.operatorRole}${activeHat ? `/${activeHat}` : ''} context. Ask your account owner if this should change.`;
      break;
    }

    // Rendering tools terminate the loop: the agent's call is the
    // final answer. The chat UI will render the structured view.
    if (RENDERING_TOOLS.has(toolUse.toolName)) {
      const rendered = await runRenderingTool(args.tenantId, toolUse.toolName, toolUse.input);
      lastAgentText = rendered.summary;
      viewPayload = rendered.payload;
      break;
    }

    // Proposal tools terminate the loop too: the agent has handed off
    // the request to the review queue. The chat turn carries the
    // action id so the UI can link to it.
    if (PROPOSAL_TOOLS.has(toolUse.toolName)) {
      const proposal = await runProposalTool(
        args.tenantId,
        toolUse.toolName,
        toolUse.input,
        args.operatorRole,
      );
      lastAgentText = proposal.summary;
      proposedActionId = proposal.actionId;
      break;
    }

    // Action-only tools terminate the loop too: they fire a
    // background side effect (e.g. enqueue a pricing-bootstrap job)
    // and the agent's summary is the operator-visible reply.
    if (ACTION_ONLY_TOOLS.has(toolUse.toolName)) {
      const preHook = renderPreActionHook({ toolName: toolUse.toolName, activeHat });
      if (preHook) {
        await appendChatTurn(args.tenantId, {
          operatorId: args.operatorId,
          role: 'system',
          content: preHook.content,
          payload: preHook.payload,
        });
      }
      const result = await runActionOnlyTool(
        args.tenantId,
        toolUse.toolName,
        toolUse.input,
        args.pricingBootstrapEnqueue,
      );
      const postHook = renderPostActionHook({
        toolName: toolUse.toolName,
        activeHat,
        outcome: result.summary.toLowerCase().includes("couldn't") ? 'blocked' : 'queued',
      });
      if (postHook) actionHookPayload = postHook.payload;
      lastAgentText = result.summary;
      break;
    }

    const toolResult = await runTool(args.tenantId, toolUse.toolName, toolUse.input);
    userText = `${transcript}\n\n[tool_result for ${toolUse.toolName}]\n${JSON.stringify(toolResult)}\n\nWith this result, reply to the operator.`;
  }

  if (lastAgentText === null) {
    lastAgentText = 'I tried a few times but couldn’t finish answering. Could you try rephrasing?';
    logger.warn(
      { tenantId: args.tenantId, operatorId: args.operatorId, toolCallsMade },
      'operator agent: max turns exceeded',
    );
  }

  const payload: Record<string, unknown> = { toolCallsMade };
  if (viewPayload) payload.view = viewPayload;
  if (activeHat) payload.activeHat = activeHat;
  if (visibleCapsules.length > 0) {
    payload.contextCapsules = visibleCapsules.map((capsule) => ({
      id: capsule.id ?? null,
      dataScope: capsule.dataScope,
      redactionPolicy: capsule.redactionPolicy,
      sourceRefs: capsule.sourceRefs,
      expiresAt: capsule.expiresAt.toISOString(),
      reauthAfter: capsule.reauthAfter.toISOString(),
    }));
  }
  if (actionHookPayload) payload.actionHook = actionHookPayload;

  const agentTurn = await appendChatTurn(args.tenantId, {
    operatorId: args.operatorId,
    role: 'agent',
    content: lastAgentText,
    payload,
    ...(proposedActionId ? { actionId: proposedActionId } : {}),
  });

  return { operatorTurn, agentTurn, toolCallsMade };
}

async function runTool(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  switch (name) {
    case 'find_customer_by_query':
      return findCustomerByQuery(tenantId, readString(input.query) ?? '');
    case 'get_customer_timeline': {
      const cid = readString(input.customerId);
      const limit = readNumber(input.limit) ?? MAX_TIMELINE_ITEMS;
      if (!cid) return { error: 'customerId is required' };
      const items = await getConversationTimeline(tenantId, cid as CustomerId, {
        limit: Math.min(limit, MAX_TIMELINE_ITEMS),
      });
      return items.map((it) => ({
        type: it.type,
        occurredAt: it.occurredAt.toISOString(),
        ...(it.type === 'message'
          ? {
              direction: it.direction,
              channel: it.channel,
              subject: it.subject,
              preview: it.preview,
            }
          : {
              summary: it.summary,
              startsAt: it.startsAt.toISOString(),
              endsAt: it.endsAt.toISOString(),
              status: it.status,
            }),
      }));
    }
    default:
      return { error: `unknown tool: ${name}` };
  }
}

interface CustomerCandidate {
  readonly customerId: string;
  readonly displayName: string | null;
  readonly email: string | null;
}

async function findCustomerByQuery(
  tenantId: TenantId,
  query: string,
): Promise<readonly CustomerCandidate[]> {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];

  // Two strategies: if the query looks like an email, exact match
  // through the email index. Otherwise scan customer display names.
  if (trimmed.includes('@')) {
    const found = await findCustomerByEmail(tenantId, trimmed);
    if (!found) return [];
    return [
      {
        customerId: found.customerId,
        displayName: null,
        email: found.email,
      },
    ];
  }

  const all = await listCustomers(tenantId);
  const scored = all
    .filter((c) => (c.displayName ?? '').toLowerCase().includes(trimmed))
    .slice(0, FIND_CUSTOMER_LIMIT);
  return scored.map((c) => ({
    customerId: c.id,
    displayName: c.displayName,
    email: null,
  }));
}

interface RenderedView {
  readonly summary: string;
  // null when the rendering tool failed (e.g., customer not found): the
  // summary explains the failure but no view payload is attached to the
  // chat turn.
  readonly payload: Readonly<Record<string, unknown>> | null;
}

async function runRenderingTool(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<RenderedView> {
  switch (name) {
    case 'render_customer_profile': {
      const customerId = readString(input.customerId);
      const summary = readString(input.summary) ?? 'Profile';
      if (!customerId) {
        return {
          summary: 'I needed a customerId to render the profile but none was provided.',
          payload: null,
        };
      }
      const profile = await getCustomerProfile(tenantId, customerId as CustomerId, {
        timelineLimit: 10,
      });
      if (!profile) {
        return {
          summary: `I couldn’t find customer ${customerId}.`,
          payload: null,
        };
      }
      return {
        summary,
        payload: {
          kind: 'customer_profile',
          customerProfile: serializeCustomerProfile(profile),
        },
      };
    }
    case 'find_eligible_operators':
      return findEligibleOperators(tenantId, input);
    default:
      return {
        summary: `I tried to render ${name} but I don't know how to render that.`,
        payload: null,
      };
  }
}

// Logistics-as-tool. Loads the tenant's job-eligible operators (owner,
// journeyman, apprentice; status=active) and ranks them against the
// supplied job parameters via rankCandidates. The chat UI shows the
// ranking; the operator decides who actually gets the work.
async function findEligibleOperators(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<RenderedView> {
  const summary = readString(input.summary) ?? 'Candidate ranking.';
  const operators = await listActiveOperatorsByRole(tenantId, [
    'owner',
    'journeyman',
    'apprentice',
  ]);
  if (operators.length === 0) {
    return {
      summary: 'No active operators on this tenant; nothing to rank.',
      payload: null,
    };
  }
  // Build JobMatchInput conditionally — exactOptionalPropertyTypes
  // forbids passing undefined to optional fields, and the kernel treats
  // an omitted field differently from a present-but-null one.
  const job: JobMatchInput = {};
  const requiredCertifications = readStringArray(input.requiredCertifications);
  if (requiredCertifications) Object.assign(job, { requiredCertifications });
  const requiredCategories = readStringArray(input.requiredCategories);
  if (requiredCategories) Object.assign(job, { requiredCategories });
  const timeWindowStart = readDate(input.timeWindowStart);
  if (timeWindowStart) Object.assign(job, { timeWindowStart });
  const timeWindowEnd = readDate(input.timeWindowEnd);
  if (timeWindowEnd) Object.assign(job, { timeWindowEnd });
  const durationHours = readNumber(input.durationHours);
  if (durationHours !== null) Object.assign(job, { durationHours });
  const locationLat = readNumber(input.locationLat);
  if (locationLat !== null) Object.assign(job, { locationLat });
  const locationLng = readNumber(input.locationLng);
  if (locationLng !== null) Object.assign(job, { locationLng });
  const ranked = rankCandidates(
    job,
    operators.map((o) => ({
      operatorId: o.id,
      skillProfile: o.skillProfile,
    })),
  );
  // Build a name lookup so the rendered view shows displayName, not raw ids.
  const nameById = new Map(operators.map((o) => [o.id, o.displayName]));
  return {
    summary,
    payload: {
      kind: 'eligible_operators',
      candidates: ranked.map((r) => ({
        operatorId: r.operatorId,
        operatorName: nameById.get(r.operatorId) ?? r.operatorId,
        eligible: r.eligible,
        score: Number(r.score.toFixed(3)),
        reasons: r.reasons,
      })),
    },
  };
}

// Wire-format serialization for the view payload. Dates become ISO
// strings so the JSONB roundtrip through Postgres preserves them.
function serializeCustomerProfile(profile: CustomerProfile): Record<string, unknown> {
  return {
    customer: {
      id: profile.customer.id,
      displayName: profile.customer.displayName,
      notes: profile.customer.notes,
      status: profile.customer.status,
      createdAt: profile.customer.createdAt.toISOString(),
    },
    emails: profile.emails,
    phones: profile.phones,
    messageCount: profile.messageCount,
    firstSeenAt: profile.firstSeenAt ? profile.firstSeenAt.toISOString() : null,
    pendingActionCount: profile.pendingActionCount,
    recentTimeline: profile.recentTimeline.map((it) => ({
      type: it.type,
      occurredAt: it.occurredAt.toISOString(),
      ...(it.type === 'message'
        ? {
            direction: it.direction,
            channel: it.channel,
            subject: it.subject,
            preview: it.preview,
          }
        : {
            summary: it.summary,
            startsAt: it.startsAt.toISOString(),
            endsAt: it.endsAt.toISOString(),
            status: it.status,
          }),
    })),
  };
}

interface ProposalResult {
  readonly summary: string;
  readonly actionId: ActionId | null;
}

interface ActionOnlyResult {
  readonly summary: string;
}

async function runActionOnlyTool(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
  enqueue: PricingBootstrapEnqueue | undefined,
): Promise<ActionOnlyResult> {
  switch (name) {
    case 'refresh_pricing_scrape':
      return refreshPricingScrape(tenantId, input, enqueue);
    default:
      return { summary: `I tried to fire ${name} but I don't know how.` };
  }
}

async function refreshPricingScrape(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  enqueue: PricingBootstrapEnqueue | undefined,
): Promise<ActionOnlyResult> {
  const summary = readString(input.summary) ?? 'Refreshing pricing scrape.';
  const state = await getOnboardingState(tenantId);
  const step3 = state?.stepData?.['3'] as Record<string, unknown> | undefined;
  const websiteUrl = step3 && typeof step3.websiteUrl === 'string' ? step3.websiteUrl : null;
  if (!websiteUrl) {
    return {
      summary:
        "I don't have a website URL on file from onboarding — can't scrape one. If you've added a site since, share the URL and I'll add it.",
    };
  }
  if (!enqueue) {
    return {
      summary:
        'Pricing scrape is configured for production only — in this environment the scheduler queue is disabled.',
    };
  }
  try {
    await enqueue({ tenantId, websiteUrl, correlationId: null });
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), tenantId, websiteUrl },
      'refresh_pricing_scrape: failed to enqueue',
    );
    return {
      summary: `I couldn't queue the scrape just now: ${err instanceof Error ? err.message : 'unknown error'}. Try again in a minute?`,
    };
  }
  return { summary };
}

async function runProposalTool(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
  proposerRole: OperatorRole,
): Promise<ProposalResult> {
  switch (name) {
    case 'propose_tenant_policy':
      return proposeTenantPolicy(tenantId, input, proposerRole);
    case 'request_data_access':
      return proposeAccessRequest(tenantId, input, proposerRole);
    default:
      return {
        summary: `I tried to propose ${name} but I don't know how.`,
        actionId: null,
      };
  }
}

async function proposeAccessRequest(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  proposerRole: OperatorRole,
): Promise<ProposalResult> {
  const requestedScope = parseDataScope(input.requestedScope);
  const requestedForHat = parseAgentHat(input.requestedForHat);
  const requestedByHat = parseAgentHat(input.requestedByHat) ?? requestedForHat;
  const reason = readString(input.reason);
  const intendedAction = readString(input.intendedAction);
  const redactionPolicy = parseRedactionPolicy(input.redactionPolicy) ?? undefined;
  if (!requestedScope || !requestedForHat || !requestedByHat || !reason || !intendedAction) {
    return {
      summary:
        'I couldn’t queue that access request — I needed a valid data scope, target hat, reason, and intended action.',
      actionId: null,
    };
  }
  const ttlMinutes = readNumber(input.ttlMinutes);
  const reauthMinutes = readNumber(input.reauthMinutes);
  const payload: Record<string, unknown> = {
    ...buildAccessRequestPayload({
      requestedScope,
      requestedByHat,
      requestedForHat,
      reason,
      intendedAction,
      ...(ttlMinutes !== null ? { ttlMs: ttlMinutes * 60_000 } : {}),
      ...(reauthMinutes !== null ? { reauthMs: reauthMinutes * 60_000 } : {}),
      ...(redactionPolicy ? { redactionPolicy } : {}),
    }),
  };

  const actionType = 'access_request';
  const reviewClass: ReviewClass = classifyAction({
    actionType,
    payload,
    proposerRole,
  });
  const phase = await getCurrentPhase(tenantId, actionType);
  const signetPreflight = await getSignet().preflight({ tenantId, actionType });
  const decisionResult = await decideWithPolicies({
    tenantId,
    actionType,
    reviewClass,
    confidence: 1,
    phase,
    payload,
    signetPreflight,
  });
  const { decision } = decisionResult;
  const action = await createAction(tenantId, {
    proposedBy: 'operator-facing',
    actionType,
    reviewClass,
    confidence: 1,
    payload,
    rationale: {
      hypervisor_decision: decision.kind,
      hypervisor_reason: decision.reason,
      origin: 'operator_chat',
      requested_scope: requestedScope,
      requested_for_hat: requestedForHat,
      // GAP-F-016: preserve structured policy violations / snapshot hash /
      // unavailability rather than discarding them.
      ...policyRationaleFields(decisionResult),
    },
    proposalAuthority: signetPreflight,
    disposition: decision.kind === 'reject' ? 'rejected' : 'pending',
  });
  if (decision.kind === 'reject') {
    return {
      summary: `I couldn’t queue that access request — ${decision.reason}.`,
      actionId: action.id,
    };
  }
  return {
    summary: `Queued access request for ${requestedScope} in the ${requestedForHat} hat. Approval creates a bounded context capsule.`,
    actionId: action.id,
  };
}

async function proposeTenantPolicy(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  proposerRole: OperatorRole,
): Promise<ProposalResult> {
  // Authority gate: only owners may propose policy changes. Non-owners
  // are refused at the tool boundary so the proposal never reaches the
  // hypervisor — keeps the review queue free of spam from roles that
  // can't commit policy anyway.
  if (!canProposePolicyChanges(proposerRole)) {
    return {
      summary: `Policy proposals require the owner role; your account is ${proposerRole}.`,
      actionId: null,
    };
  }

  const key = readString(input.key);
  const summary = readString(input.summary) ?? 'Policy proposal queued for your review.';
  const value = readObject(input.value);
  const notes = readString(input.notes);
  if (!key || !value) {
    return {
      summary: 'I couldn’t queue that policy — I needed both a key and a value.',
      actionId: null,
    };
  }

  // GAP-F-013: reject a malformed value or an unknown key at the propose
  // boundary so the operator gets immediate, specific feedback rather than
  // a queued policy that turns out to do nothing (or that the shipper
  // later rejects). The shipper re-validates on the write path as a
  // backstop; this is the early, operator-facing gate.
  const validation = validatePolicyValue(key, value);
  if (!validation.ok) {
    const hint = validation.unknownKey
      ? ` Known policy keys: ${knownPolicyKeys().join(', ')}.`
      : '';
    return {
      summary: `I couldn’t queue that policy — ${validation.reason}.${hint}`,
      actionId: null,
    };
  }

  const actionType = 'set_tenant_policy';
  const payload: Record<string, unknown> = { key, value: validation.value };
  if (notes) payload.notes = notes;

  const reviewClass: ReviewClass = classifyAction({ actionType, payload, proposerRole });
  const phase = await getCurrentPhase(tenantId, actionType);
  const signetPreflight = await getSignet().preflight({ tenantId, actionType });
  const decisionResult = await decideWithPolicies({
    tenantId,
    actionType,
    reviewClass,
    confidence: 1, // operator-initiated; the agent isn't guessing
    phase,
    payload,
    signetPreflight,
  });
  const { decision } = decisionResult;

  // Even rejected proposals get persisted as actions (with disposition
  // 'rejected' on insert) so the operator can see them and the audit
  // trail is intact. queue is the v0 happy path.
  const action = await createAction(tenantId, {
    proposedBy: 'operator-facing',
    actionType,
    reviewClass,
    confidence: 1,
    payload,
    rationale: {
      hypervisor_decision: decision.kind,
      hypervisor_reason: decision.reason,
      origin: 'operator_chat',
      // GAP-F-016: preserve structured policy violations / snapshot hash /
      // unavailability rather than discarding them.
      ...policyRationaleFields(decisionResult),
    },
    proposalAuthority: signetPreflight,
    disposition: decision.kind === 'reject' ? 'rejected' : 'pending',
  });

  if (decision.kind === 'reject') {
    return {
      summary: `I couldn’t queue that policy — ${decision.reason}.`,
      actionId: action.id,
    };
  }
  return { summary, actionId: action.id };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readObject(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readStringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) if (typeof item === 'string') out.push(item);
  return out.length > 0 ? out : null;
}

function readDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
