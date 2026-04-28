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
import { logger } from '../observability/logger.js';
import { getConversationTimeline } from '../persistence/conversation-timeline.js';
import { findCustomerByEmail } from '../persistence/customer-emails.js';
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

const OPERATOR_TOOLS: readonly AgentTool[] = [FIND_CUSTOMER_TOOL, GET_TIMELINE_TOOL];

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

  const agentTurn = await appendChatTurn(args.tenantId, {
    operatorId: args.operatorId,
    role: 'agent',
    content: lastAgentText,
    payload: { toolCallsMade },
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

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
