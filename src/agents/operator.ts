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
import type { CustomerId, OperatorId, TenantId } from '../domain/types.js';
import {
  type ReviewClass,
  classifyAction,
  decideWithPolicies,
  getCurrentPhase,
} from '../hypervisor/index.js';
import { logger } from '../observability/logger.js';
import { type ActionId, createAction } from '../persistence/actions.js';
import { getConversationTimeline } from '../persistence/conversation-timeline.js';
import { findCustomerByEmail } from '../persistence/customer-emails.js';
import { type CustomerProfile, getCustomerProfile } from '../persistence/customer-profile.js';
import { listCustomers } from '../persistence/customers.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../persistence/operator-chat.js';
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

const OPERATOR_TOOLS: readonly AgentTool[] = [
  FIND_CUSTOMER_TOOL,
  GET_TIMELINE_TOOL,
  RENDER_CUSTOMER_PROFILE_TOOL,
  PROPOSE_POLICY_TOOL,
];

// Tools whose output IS the agent's reply rather than data fed back
// into the next turn. When one is called, the loop stops, the chat UI
// renders the structured payload, and the agent's `summary` argument
// becomes the turn's prose content.
const RENDERING_TOOLS = new Set(['render_customer_profile']);

// Tools that propose a queued action via the hypervisor. The agent's
// call terminates the loop; the chat turn carries an action_id pointing
// at the queued proposal so the operator can approve it from the review
// queue (or, in 6c+, inline in the chat).
const PROPOSAL_TOOLS = new Set(['propose_tenant_policy']);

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
  readonly operatorMessage: string;
}

export interface RunOperatorTurnResult {
  readonly operatorTurn: ChatTurn;
  readonly agentTurn: ChatTurn;
  readonly toolCallsMade: number;
}

export async function runOperatorTurn(args: RunOperatorTurnArgs): Promise<RunOperatorTurnResult> {
  const operatorTurn = await appendChatTurn(args.tenantId, {
    operatorId: args.operatorId,
    role: 'operator',
    content: args.operatorMessage,
  });

  const prompt = (await loadOperatorPrompt()).replace('{{operator_name}}', args.tenantName);

  // Build the conversational context: the most recent N turns including
  // the operator's just-appended message. The agent sees the actual
  // chat history rather than re-deriving it from a single prompt.
  const recent = await listChatTurns(args.tenantId, args.operatorId, {
    limit: 20,
    direction: 'asc',
  });
  const transcript = recent.map((t) => `[${t.role}] ${t.content}`).join('\n\n');

  let toolCallsMade = 0;
  let lastAgentText: string | null = null;
  let viewPayload: Readonly<Record<string, unknown>> | null = null;
  let proposedActionId: ActionId | null = null;
  let userText = transcript;

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const result: AgentTurnResult = await args.transport.run({
      systemPrompt: prompt,
      userText,
      tools: OPERATOR_TOOLS,
    });

    const toolUse = result.toolUses[0];
    if (!toolUse) {
      // Agent produced a reply; we're done.
      lastAgentText = result.text ?? '(no response)';
      break;
    }

    toolCallsMade += 1;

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
      const proposal = await runProposalTool(args.tenantId, toolUse.toolName, toolUse.input);
      lastAgentText = proposal.summary;
      proposedActionId = proposal.actionId;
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
    default:
      return {
        summary: `I tried to render ${name} but I don't know how to render that.`,
        payload: null,
      };
  }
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
    messageCount: profile.messageCount,
    firstSeenAt: profile.firstSeenAt ? profile.firstSeenAt.toISOString() : null,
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

async function runProposalTool(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<ProposalResult> {
  switch (name) {
    case 'propose_tenant_policy':
      return proposeTenantPolicy(tenantId, input);
    default:
      return {
        summary: `I tried to propose ${name} but I don't know how.`,
        actionId: null,
      };
  }
}

async function proposeTenantPolicy(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<ProposalResult> {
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

  const actionType = 'set_tenant_policy';
  const payload: Record<string, unknown> = { key, value };
  if (notes) payload.notes = notes;

  const reviewClass: ReviewClass = classifyAction({ actionType, payload });
  const phase = await getCurrentPhase(tenantId, actionType);
  const { decision } = await decideWithPolicies({
    tenantId,
    actionType,
    reviewClass,
    confidence: 1, // operator-initiated; the agent isn't guessing
    phase,
    payload,
    signetPreflight: { allowed: true },
  });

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
    },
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
