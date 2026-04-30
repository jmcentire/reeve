// Onboarder agent. Walks a freshly-signed-up operator through the
// eight-step v0.5 self-serve onboarding flow (see
// docs/onboarding-flow-design.md). v0.5 slice 2 wires up steps 1 + 2;
// later slices add web-presence scrape, OAuth, phone-number provisioning,
// Stripe Connect, QBO ingest, and the first-conversation rehearsal.
//
// Shape note: unlike the receptionist or operator agents, the onboarder's
// tools mutate state directly rather than queuing actions for review. The
// operator is the principal during onboarding — there is no review queue
// for "did I really tell you my business name?". The hypervisor still
// gates customer-facing actions in Phase 1; this agent is pre-Phase-1.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type {
  OnboardingStep,
  OperatorId,
  TenantId,
  TenantOnboardingState,
} from '../domain/types.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../persistence/operator-chat.js';
import { ensureOnboardingState, recordStepCompletion } from '../persistence/tenant-onboarding.js';
import { setTenantName } from '../persistence/tenants.js';
import type { AgentTool, AgentTransport } from './runtime.js';

const SET_BUSINESS_NAME_TOOL: AgentTool = {
  name: 'set_business_name',
  description:
    "Step 1 of onboarding. Records the operator's business name on the tenant and advances the cursor to step 2. Call when the operator has supplied a recognizable business name; the chat UI shows a small completion card alongside your `summary`.",
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          'The business name as the operator typed it (whitespace-trimmed). Used as tenant.name going forward.',
      },
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Friendly, specific, ends by teeing up step 2. Example: "Got it — Acme Plumbing. Next up I want to know what kinds of work you do."',
      },
    },
    required: ['name', 'summary'],
  },
};

const RECORD_SERVICES_TOOL: AgentTool = {
  name: 'record_services',
  description:
    'Step 2 of onboarding. Records the services list under the onboarding state and advances the cursor to step 3. Call when the operator has answered "what kinds of services do you offer?". The structured list is your extraction from their messy text; rawText preserves the original for audit.',
  inputSchema: {
    type: 'object',
    properties: {
      rawText: {
        type: 'string',
        description:
          "The operator's verbatim answer. Stored as the audit trail; reflects how they describe their work in their own voice.",
      },
      services: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description:
                'Short snake_case identifier. Examples: drain_cleaning, water_heater_install, ac_tuneup.',
            },
            description: {
              type: 'string',
              description:
                'One-line natural-language description. Example: "Drain unclogging for residential customers."',
            },
          },
          required: ['name', 'description'],
        },
        description:
          'Structured extraction of the services list. Three to ten entries is typical; do not over-split.',
      },
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Reflect back what you understood and offer a chance to correct. Example: "So I\'m hearing residential plumbing, drain work, water heaters, occasional emergencies. Does that match?"',
      },
    },
    required: ['rawText', 'services', 'summary'],
  },
};

const ONBOARDER_TOOLS: readonly AgentTool[] = [SET_BUSINESS_NAME_TOOL, RECORD_SERVICES_TOOL];

let cachedPrompt: string | undefined;

async function loadOnboarderPrompt(): Promise<string> {
  if (cachedPrompt !== undefined) return cachedPrompt;
  const promptUrl = new URL('./prompts/onboarder.md', import.meta.url);
  cachedPrompt = await readFile(fileURLToPath(promptUrl), 'utf8');
  return cachedPrompt;
}

export interface RunOnboarderTurnArgs {
  readonly transport: AgentTransport;
  readonly tenantId: TenantId;
  readonly operatorId: OperatorId;
  readonly operatorMessage: string;
}

export interface RunOnboarderTurnResult {
  readonly operatorTurn: ChatTurn;
  readonly agentTurn: ChatTurn;
  readonly state: TenantOnboardingState;
  readonly toolCallsMade: number;
}

export async function runOnboarderTurn(
  args: RunOnboarderTurnArgs,
): Promise<RunOnboarderTurnResult> {
  const operatorTurn = await appendChatTurn(args.tenantId, {
    operatorId: args.operatorId,
    role: 'operator',
    content: args.operatorMessage,
  });

  const state = await ensureOnboardingState(args.tenantId);
  const prompt = (await loadOnboarderPrompt()).concat(
    `\n\n## Current step\n\nYou are at step ${state.currentStep} of 8. Steps 1-2 are wired; ${
      state.currentStep > 2 ? 'the future-slice fallback applies.' : 'proceed normally.'
    }\n`,
  );

  const recent = await listChatTurns(args.tenantId, args.operatorId, {
    limit: 20,
    direction: 'asc',
  });
  const transcript = recent.map((t) => `[${t.role}] ${t.content}`).join('\n\n');

  // Single LLM round-trip: the onboarder either replies with text or
  // calls one of the step-completion tools. The tool's summary IS the
  // agent reply (no tool-result feedback loop needed), so one turn
  // suffices. If the operator's input is unclear, the model replies with
  // a clarifying question instead of a tool call.
  const result = await args.transport.run({
    systemPrompt: prompt,
    userText: transcript,
    tools: ONBOARDER_TOOLS,
  });

  let toolCallsMade = 0;
  let lastAgentText: string;
  let viewPayload: Readonly<Record<string, unknown>> | null = null;
  let updatedState: TenantOnboardingState = state;

  const toolUse = result.toolUses[0];
  if (toolUse) {
    toolCallsMade += 1;
    const dispatched = await dispatchTool(args.tenantId, toolUse.toolName, toolUse.input);
    lastAgentText = dispatched.summary;
    viewPayload = dispatched.payload;
    updatedState = dispatched.state ?? updatedState;
  } else {
    lastAgentText = result.text ?? '(no response)';
  }

  const payload: Record<string, unknown> = { toolCallsMade };
  if (viewPayload) payload.view = viewPayload;

  const agentTurn = await appendChatTurn(args.tenantId, {
    operatorId: args.operatorId,
    role: 'agent',
    content: lastAgentText,
    payload,
  });

  return { operatorTurn, agentTurn, state: updatedState, toolCallsMade };
}

interface DispatchedTool {
  readonly summary: string;
  readonly payload: Readonly<Record<string, unknown>> | null;
  readonly state: TenantOnboardingState | null;
}

async function dispatchTool(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  switch (name) {
    case 'set_business_name':
      return setBusinessName(tenantId, input);
    case 'record_services':
      return recordServices(tenantId, input);
    default:
      return {
        summary: `I tried to call ${name}, but I don't know that tool yet.`,
        payload: null,
        state: null,
      };
  }
}

async function setBusinessName(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  const rawName = readString(input.name);
  const summary = readString(input.summary) ?? 'Business name saved.';
  const name = rawName?.trim();
  if (!name) {
    return {
      summary: "I couldn't read a business name from that. What's it called?",
      payload: null,
      state: null,
    };
  }
  await setTenantName(tenantId, name);
  const next: OnboardingStep = 2;
  const state = await recordStepCompletion(tenantId, {
    step: 1,
    stepData: { businessName: name },
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 1,
      nextStep: next,
      detail: { businessName: name },
    },
    state,
  };
}

interface ServiceEntry {
  readonly name: string;
  readonly description: string;
}

async function recordServices(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  const rawText = readString(input.rawText);
  const services = readServices(input.services);
  const summary = readString(input.summary) ?? 'Services list saved.';
  if (!rawText || services.length === 0) {
    return {
      summary:
        'I needed both your verbatim answer and at least one structured service to record. Try walking me through the work again?',
      payload: null,
      state: null,
    };
  }
  const next: OnboardingStep = 3;
  const state = await recordStepCompletion(tenantId, {
    step: 2,
    stepData: { rawText, services },
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 2,
      nextStep: next,
      detail: { services },
    },
    state,
  };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readServices(value: unknown): readonly ServiceEntry[] {
  if (!Array.isArray(value)) return [];
  const out: ServiceEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = readString(rec.name);
    const description = readString(rec.description);
    if (!name || !description) continue;
    out.push({ name: name.trim(), description: description.trim() });
  }
  return out;
}
