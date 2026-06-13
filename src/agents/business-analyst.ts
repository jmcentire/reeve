// Business-analyst agent. Read-only analytical agent restricted at
// the route layer to owner + bookkeeper. Answers operational
// questions ("how many customers do we have?", "what's queue depth
// look like?", "revenue this month?") by calling small projection
// tools that return aggregated data, then composing a markdown
// answer the operator sees in the analyst chat.
//
// No proposal tools, no rendering tools, no mutations. The one
// terminal-state tool is `save_analysis`, which appends a row to
// the business_analyses audit table — that row is the canonical
// record of what the analyst told the operator on this turn.
//
// The tool-use loop caps at MAX_TURNS so a malformed loop can't
// burn unbounded tokens. After MAX_TURNS the agent's last
// free-text reply is used; if there is none, a graceful fallback
// is recorded.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { registerRole } from '../domain/role-catalog.js';
import type { OperatorId, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { withPactKey } from '../observability/sentinel.js';
import {
  actionThroughput,
  customerCount,
  openTicketsSummary,
  queueDepth,
  revenueSummary,
} from '../persistence/analyst-projections.js';
import { type BusinessAnalysis, saveBusinessAnalysis } from '../persistence/business-analyses.js';
import type { AgentTool, AgentTransport, AgentTurnResult } from './runtime.js';

const MAX_TURNS = 6;
const PROMPT_PATH = new URL('./prompts/business-analyst.md', import.meta.url);

let cachedPrompt: Promise<string> | undefined;
async function loadAnalystPrompt(): Promise<string> {
  if (!cachedPrompt) {
    cachedPrompt = readFile(fileURLToPath(PROMPT_PATH), 'utf8');
  }
  return cachedPrompt;
}

const QUERY_REVIEW_QUEUE_DEPTH_TOOL: AgentTool = {
  name: 'query_review_queue_depth',
  description:
    'Returns the current pending-action count plus a breakdown by review_class and action_type. Use to answer "how big is the queue?" or "what types of actions are flagged most often?".',
  inputSchema: { type: 'object', properties: {} },
};

const QUERY_CUSTOMER_COUNT_TOOL: AgentTool = {
  name: 'query_customer_count',
  description:
    'Returns the total customer count for the tenant plus how many were added in the last `window_days` (default 30). Use for growth questions like "how many new customers this month?".',
  inputSchema: {
    type: 'object',
    properties: {
      window_days: {
        type: 'integer',
        minimum: 1,
        maximum: 365,
        description: 'Window size in days. Defaults to 30.',
      },
    },
  },
};

const QUERY_REVENUE_SUMMARY_TOOL: AgentTool = {
  name: 'query_revenue_summary',
  description:
    'Returns succeeded payment cents (gross), refunded cents, and net = gross - refunded over the window. Cents and currency literal. Defaults to a 30-day window.',
  inputSchema: {
    type: 'object',
    properties: {
      window_days: {
        type: 'integer',
        minimum: 1,
        maximum: 365,
        description: 'Window size in days. Defaults to 30.',
      },
    },
  },
};

const QUERY_OPEN_TICKETS_TOOL: AgentTool = {
  name: 'query_open_tickets',
  description:
    'Returns total open + in-progress tickets and a breakdown by priority. Done / cancelled tickets are excluded.',
  inputSchema: { type: 'object', properties: {} },
};

const QUERY_ACTION_THROUGHPUT_TOOL: AgentTool = {
  name: 'query_action_throughput',
  description:
    'Returns actions created in the window (default 7 days), grouped by disposition. Use for trust-score questions ("how often is the agent being approved?") and queue-velocity questions.',
  inputSchema: {
    type: 'object',
    properties: {
      window_days: {
        type: 'integer',
        minimum: 1,
        maximum: 90,
        description: 'Window size in days. Defaults to 7.',
      },
    },
  },
};

const SAVE_ANALYSIS_TOOL: AgentTool = {
  name: 'save_analysis',
  description:
    'Records your final answer + an optional structured-data payload to the audit log. Call this exactly once when you are ready to deliver the answer; it terminates the turn.',
  inputSchema: {
    type: 'object',
    properties: {
      answer: {
        type: 'string',
        description:
          'The markdown answer the operator sees. Quote specific numbers from the tool results you called.',
      },
      structured_data: {
        type: 'object',
        description:
          'Optional machine-readable payload of the data the answer summarizes. Useful for charts the operator may render later.',
        additionalProperties: true,
      },
    },
    required: ['answer'],
  },
};

const ANALYST_TOOLS: readonly AgentTool[] = [
  QUERY_REVIEW_QUEUE_DEPTH_TOOL,
  QUERY_CUSTOMER_COUNT_TOOL,
  QUERY_REVENUE_SUMMARY_TOOL,
  QUERY_OPEN_TICKETS_TOOL,
  QUERY_ACTION_THROUGHPUT_TOOL,
  SAVE_ANALYSIS_TOOL,
];

// Tools other than save_analysis are pure data lookups — they
// return JSON the agent reads, then it loops to the next turn.
const LOOKUP_TOOL_NAMES = new Set<string>([
  'query_review_queue_depth',
  'query_customer_count',
  'query_revenue_summary',
  'query_open_tickets',
  'query_action_throughput',
]);

export interface RunAnalystTurnArgs {
  readonly transport: AgentTransport;
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly operatorId: OperatorId;
  readonly question: string;
}

export interface RunAnalystTurnResult {
  readonly analysis: BusinessAnalysis;
  readonly toolCallsMade: number;
}

// Stateless analyst turn: ask, gather, save. The conversation
// transcript lives in the analyst chat surface (via business_analyses
// rows), not in a chat-turns table — every Q&A is its own row.
export async function runAnalystTurn(args: RunAnalystTurnArgs): Promise<RunAnalystTurnResult> {
  return withPactKey('src_agents_business_analyst', () => runAnalystTurnInner(args));
}

async function runAnalystTurnInner(args: RunAnalystTurnArgs): Promise<RunAnalystTurnResult> {
  const prompt = (await loadAnalystPrompt()).replace('{{operator_name}}', args.tenantName);

  let userText = args.question;
  let toolCallsMade = 0;
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  const toolsCalled: string[] = [];
  let finalAnswer: string | null = null;
  let structuredData: Readonly<Record<string, unknown>> = {};
  let lastFreeText: string | null = null;

  for (let turn = 0; turn < MAX_TURNS; turn += 1) {
    const result: AgentTurnResult = await args.transport.run({
      systemPrompt: prompt,
      userText,
      tools: ANALYST_TOOLS,
    });
    totalTokensIn += result.usage.inputTokens;
    totalTokensOut += result.usage.outputTokens;
    if (result.text !== null && result.text !== undefined) lastFreeText = result.text;

    const toolUse = result.toolUses[0];
    if (!toolUse) {
      // Agent produced free text without calling save_analysis. We
      // accept it as the answer — the operator gets prose; the audit
      // row gets the same prose.
      break;
    }
    toolCallsMade += 1;
    toolsCalled.push(toolUse.toolName);

    if (toolUse.toolName === 'save_analysis') {
      const answer = readString(toolUse.input.answer);
      if (!answer) {
        logger.warn(
          { tenantId: args.tenantId, operatorId: args.operatorId },
          'business-analyst: save_analysis called without answer text',
        );
        break;
      }
      finalAnswer = answer;
      const sd = toolUse.input.structured_data;
      if (sd && typeof sd === 'object' && !Array.isArray(sd)) {
        structuredData = sd as Readonly<Record<string, unknown>>;
      }
      break;
    }

    if (LOOKUP_TOOL_NAMES.has(toolUse.toolName)) {
      const toolResult = await runLookup(args.tenantId, toolUse.toolName, toolUse.input);
      userText = `${args.question}\n\n[tool_result for ${toolUse.toolName}]\n${JSON.stringify(toolResult)}\n\nWith this result, continue or call save_analysis with the final answer.`;
      continue;
    }

    // Defense in depth: reject any tool name that isn't in the
    // analyst's whitelist. Logged at warn so post-mortems can
    // see attempted out-of-scope calls.
    logger.warn(
      {
        tenantId: args.tenantId,
        operatorId: args.operatorId,
        attemptedTool: toolUse.toolName,
      },
      'business-analyst: rejected tool call out of role scope',
    );
    finalAnswer = `That request needed a tool I'm not authorized to use as the analyst. Try asking the operator chat instead.`;
    break;
  }

  const answer =
    finalAnswer ??
    lastFreeText ??
    'I tried a few times but could not finish answering. Try rephrasing the question.';

  if (finalAnswer === null) {
    logger.warn(
      { tenantId: args.tenantId, operatorId: args.operatorId, toolCallsMade },
      'business-analyst: did not call save_analysis; using last free text',
    );
  }

  const analysis = await saveBusinessAnalysis(args.tenantId, {
    askedByOperatorId: args.operatorId,
    question: args.question,
    answer,
    structuredData,
    toolsCalled,
    tokensIn: totalTokensIn,
    tokensOut: totalTokensOut,
  });

  return { analysis, toolCallsMade };
}

async function runLookup(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  switch (name) {
    case 'query_review_queue_depth':
      return queueDepth(tenantId);
    case 'query_customer_count':
      return customerCount(tenantId, readNumber(input.window_days) ?? 30);
    case 'query_revenue_summary':
      return revenueSummary(tenantId, readNumber(input.window_days) ?? 30);
    case 'query_open_tickets':
      return openTicketsSummary(tenantId);
    case 'query_action_throughput':
      return actionThroughput(tenantId, readNumber(input.window_days) ?? 7);
    default:
      return { error: `unknown tool: ${name}` };
  }
}

function readString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function readNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

// Register the role in the catalog. The catalog drives the
// /operator/roles introspection page; declaring tools + actions
// here keeps the operator-visible documentation honest.
registerRole({
  id: 'business-analyst',
  privilegeClass: 'pa',
  directability: 'principal_only',
  description:
    'Analytical agent for owners + bookkeepers. Answers operational questions about queue depth, revenue, customer growth, and ticket health using read-only projections.',
  promptPath: 'src/agents/prompts/business-analyst.md',
  tools: ANALYST_TOOLS.map((t) => ({
    kind: 'read' as const,
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  })),
  actions: [],
  constraints: [
    {
      description:
        'Owner + bookkeeper only at the route layer. The agent is restricted to canSeeFinancials roles since revenue is a primary surface.',
      enforcement: 'role_permission',
    },
    {
      description:
        'Read-only by construction. The analyst proposes no actions and ships nothing; every conclusion lands in business_analyses (append-only audit).',
      enforcement: 'db',
    },
  ],
});
