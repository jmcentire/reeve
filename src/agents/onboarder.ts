// Onboarder agent. Walks a freshly-signed-up operator through the
// eight-step v0.5 self-serve onboarding flow (see
// docs/onboarding-flow-design.md). All eight steps are wired:
// 1. set_business_name — capture tenant.name
// 2. record_services — services + detected vertical
// 3. record_web_presence — URL, phone, hours; fires pricing-bootstrap
// 4. record_inbox_calendar_oauth | skip_inbox_calendar — Gmail+Calendar
// 5. provision_phone_number | record_port_in_request — Telnyx number
//    (provision new) or port-in (keep existing, founder-coordinated)
// 6. record_stripe_connect | skip_stripe_connect — payment processor
// 7. record_quickbooks | skip_quickbooks — accounting (optional)
// 8. complete_onboarding — terminal commitment to Phase 1
//
// Shape note: unlike the receptionist or operator agents, the
// onboarder's tools mutate state directly rather than queuing actions
// for review. The operator is the principal during onboarding —
// there is no review queue for "did I tell you my business name?".
// The hypervisor still gates customer-facing actions in Phase 1;
// this agent is pre-Phase-1.
//
// complete_onboarding fast-forwards through any still-unrecorded
// steps without clobbering already-completed step_data — re-recording
// a completed step would replace its data with the skipped marker.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isPubliclyRoutableHostname } from '../domain/net-guard.js';
import { registerRole } from '../domain/role-catalog.js';
import type {
  OnboardingStep,
  OperatorId,
  TenantId,
  TenantOnboardingState,
} from '../domain/types.js';
import type { PricingBootstrapEnqueue } from '../jobs/pricing-bootstrap-from-onboarding.js';
import { logger } from '../observability/logger.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../persistence/operator-chat.js';
import { ensureOnboardingState, recordStepCompletion } from '../persistence/tenant-onboarding.js';
import { getTenantById, setTenantName } from '../persistence/tenants.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';
import { type Scraper, runPricingBootstrap } from './pricing-bootstrap.js';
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

const RECORD_WEB_PRESENCE_TOOL: AgentTool = {
  name: 'record_web_presence',
  description:
    "Step 3 of onboarding. Records the operator's website URL, current business phone, and business hours, then advances the cursor to step 4. Call when the operator has answered the web-presence questions; if they don't have a website, pass websiteUrl as null and continue with phone + hours. Pricing scraping fires as a follow-up (not in this tool) — your summary should mention that you'll read their site in the background and surface anything you find in their review queue.",
  inputSchema: {
    type: 'object',
    properties: {
      websiteUrl: {
        type: ['string', 'null'],
        description:
          "Public-facing site URL the operator pasted, or null if they don't have one. Should look like a URL (https://...); if the operator typed a bare domain, normalize to a URL form.",
      },
      currentPhone: {
        type: ['string', 'null'],
        description:
          "Current business phone number in E.164 form (+15555550199). Null if the operator declined to share or doesn't have one. This is just for context — Reeve isn't taking it over yet.",
      },
      businessHours: {
        type: 'string',
        description:
          'Business hours in the operator\'s own words ("M-F 8-5, Saturday by appointment", "24/7 emergency only", etc.). Plain text — Reeve normalizes to a structured shape later.',
      },
      summary: {
        type: 'string',
        description:
          "One short sentence the operator sees in chat. If they gave a website, mention you'll read it in the background. Example: \"Got it — I'll read your site for pricing and surface what I find. Next up, I'll need access to your inbox and calendar.\"",
      },
    },
    required: ['businessHours', 'summary'],
  },
};

const RECORD_SERVICES_TOOL: AgentTool = {
  name: 'record_services',
  description:
    'Step 2 of onboarding. Records the services list AND the detected vertical under the onboarding state, then advances to step 3. Call when the operator has answered "what kinds of services do you offer?". Detect the vertical from their answer (plumbing, hvac, electrical, grooming, landscaping, cleaning, mobile_mechanic, locksmith, handyman, roofing, painting, etc.) — pick the most specific snake_case label that fits. If they do something unusual or multi-vertical, use a custom label or "general_services". Vertical drives later prompt fragments and the rehearsal scenario in step 8.',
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
      vertical: {
        type: 'string',
        description:
          'snake_case identifier for the operator\'s industry. Common values: plumbing, hvac, electrical, grooming, landscaping, cleaning, mobile_mechanic, locksmith, handyman, roofing, painting, pest_control, general_services. Use a custom label for a niche vertical; use "general_services" only when truly unclear.',
      },
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Reflect back what you understood (services AND vertical) and offer a chance to correct. Example: "So I\'m hearing residential plumbing, drain work, water heaters, occasional emergencies. Does that match?"',
      },
    },
    required: ['rawText', 'services', 'vertical', 'summary'],
  },
};

const RECORD_INBOX_CALENDAR_OAUTH_TOOL: AgentTool = {
  name: 'record_inbox_calendar_oauth',
  description:
    "Step 4 of onboarding. Confirms that the operator has finished the Gmail + Google Calendar OAuth round-trip and advances the cursor to step 5. The tool verifies that a Google access token is now in Signet for this tenant; if not, it returns a polite refusal so the agent can ask the operator to retry. Use after instructing them to click the OAuth link (which lives in the chat as a clickable link the agent renders, or as a separate panel in the onboarding UI). If the operator says they don't use Gmail or want to skip, call skip_inbox_calendar instead.",
  inputSchema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Acknowledge the connection and tee up step 5. Example: "Got it — Gmail and Calendar connected. Next, let\'s pick you a phone number."',
      },
    },
    required: ['summary'],
  },
};

const SKIP_INBOX_CALENDAR_TOOL: AgentTool = {
  name: 'skip_inbox_calendar',
  description:
    "Step 4 — skip path. Records that the operator declined Gmail + Calendar (no Google Workspace, prefers email-free operation, etc.) and advances the cursor to step 5. The agent should be honest in its summary that some Reeve capabilities (auto-drafting email replies, calendar awareness) won't be available until the operator connects later.",
  inputSchema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description:
          'Short label — "no_workspace", "prefers_phone_only", "connect_later", or similar. Stored on step_data[\'4\'] for audit.',
      },
      summary: {
        type: 'string',
        description: 'One short sentence the operator sees in chat.',
      },
    },
    required: ['reason', 'summary'],
  },
};

const RECORD_STRIPE_CONNECT_TOOL: AgentTool = {
  name: 'record_stripe_connect',
  description:
    "Step 6 of onboarding. Confirms that the operator has linked their Stripe Connect account and advances the cursor to step 7. The tool verifies that a stripe connected_account_id is in Signet for this tenant. Stripe KYC may still be in review (1-3 days for some operators) — that's expected and the cursor still advances; the tenant.stripe_pending flag (set by the Stripe-Connect onboarding flow) gates send_quote and issue_refund actions until KYC clears. If the operator can't complete Stripe right now, call skip_stripe_connect.",
  inputSchema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          "One short sentence the operator sees in chat. Acknowledge the connection. Note KYC explicitly if their account is in review — the operator should know what they're seeing in their Stripe dashboard.",
      },
    },
    required: ['summary'],
  },
};

const SKIP_STRIPE_CONNECT_TOOL: AgentTool = {
  name: 'skip_stripe_connect',
  description:
    "Step 6 — skip path. Records that the operator deferred Stripe Connect (KYC barriers, already uses a different processor, will set up later) and advances the cursor to step 7. Without Stripe, Reeve can't draft invoices or process refunds — be honest about that.",
  inputSchema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description:
          'Short label — "kyc_barrier", "other_processor", "connect_later", "no_payment_processing", or similar. Stored on step_data[\'6\'].',
      },
      summary: {
        type: 'string',
        description: 'One short sentence the operator sees in chat.',
      },
    },
    required: ['reason', 'summary'],
  },
};

const RECORD_QUICKBOOKS_TOOL: AgentTool = {
  name: 'record_quickbooks',
  description:
    "Step 7 of onboarding (optional). Confirms that the operator has linked their QuickBooks Online account and advances the cursor to step 8. The tool verifies that an Intuit oauth_access_token is in Signet. QuickBooks isn't required — many operators won't have it. The skip path (skip_quickbooks) is the common case; only call this tool when the operator actually completed the OAuth.",
  inputSchema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Acknowledge the connection and tee up step 8.',
      },
    },
    required: ['summary'],
  },
};

const SKIP_QUICKBOOKS_TOOL: AgentTool = {
  name: 'skip_quickbooks',
  description:
    "Step 7 — skip path (the common case). Records that the operator doesn't use QuickBooks or wants to connect it later, and advances the cursor to step 8. No capability loss for v0.5 — Reeve learns customers as they reach out.",
  inputSchema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description:
          'Short label — "no_qbo", "connect_later", "different_accounting_software", or similar. Stored on step_data[\'7\'].',
      },
      summary: {
        type: 'string',
        description: 'One short sentence the operator sees in chat.',
      },
    },
    required: ['reason', 'summary'],
  },
};

const RECORD_PORT_IN_REQUEST_TOOL: AgentTool = {
  name: 'record_port_in_request',
  description:
    "Step 5 alternative — port-in path. Some operators have a phone number that's been on their truck and business cards for years; abandoning it isn't an option. This tool records their port-in request (current number + carrier) so the founder can coordinate the multi-day cutover with Telnyx out-of-band. v0.5 doesn't drive the Telnyx port-in API directly — the founder calls Telnyx, monitors port status, and flips the tenant over once approved. Be honest in the summary about timing: ports take 5–10 business days, customers calling the number during that window may hit voicemail. Use this instead of provision_phone_number when the operator wants to keep their existing number.",
  inputSchema: {
    type: 'object',
    properties: {
      currentNumber: {
        type: 'string',
        description:
          'The operator\'s existing business number in E.164 form (e.g. "+15035550199"). Convert from whatever shape the operator typed.',
      },
      currentCarrier: {
        type: ['string', 'null'],
        description:
          "Which carrier the number is currently with — Verizon, AT&T, T-Mobile, Bandwidth, etc. Pass null if the operator doesn't know; the founder can look it up via Telnyx.",
      },
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Be honest about the multi-day timeline. Example: "Got it — I\'ll start the port for +1-503-555-0199. Takes 5–10 business days. I\'ll tell you when Telnyx confirms; meanwhile your existing carrier still rings."',
      },
    },
    required: ['currentNumber', 'summary'],
  },
};

const PROVISION_PHONE_NUMBER_TOOL: AgentTool = {
  name: 'provision_phone_number',
  description:
    "Step 5 of onboarding. Provisions a Reeve-branded phone number for the tenant via Telnyx and records it under step_data['5']. The operator can specify an area code (NPA, e.g. '415') to bias the search; pass null to let Telnyx pick. After this tool fires, customers calling the number reach Reeve. If the host hasn't configured a phone provisioner (v0.5 concierge mode for the first design partner), the tool records the operator's preference under step_data['5'].pending so the founder can run ops/scripts/provision-tenant.ts manually — your summary should be honest about which path ran.",
  inputSchema: {
    type: 'object',
    properties: {
      areaCode: {
        type: ['string', 'null'],
        description:
          "Three-digit US area code the operator wants for their new number (e.g. '415', '503'). Pass null if they don't care or said anything like \"surprise me\".",
      },
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. If a number was provisioned, include it. Example: "Done. Your new number is +1-415-555-0123. Customers calling it reach me."',
      },
    },
    required: ['summary'],
  },
};

const COMPLETE_ONBOARDING_TOOL: AgentTool = {
  name: 'complete_onboarding',
  description:
    "Step 8 of onboarding (the terminal step). Marks steps 4-7 as skipped (those aren't wired in v0.5) and completes step 8, transitioning the tenant out of onboarding. Call this after the operator has done a 1-2 turn rehearsal and indicated they're ready to start Phase 1. The next page they see is /operator/review-queue, which will be empty until real customer interactions arrive.",
  inputSchema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          'One short sentence the operator sees in chat. Concrete about what just happened. Example: "OK, you\'re live. Phase 1 is on — every action I propose will land in your review queue. Customer interactions will start flowing here."',
      },
      rehearsalNotes: {
        type: 'string',
        description:
          'Optional brief summary of what the operator corrected during the rehearsal — feeds the apprentice as labeled examples once Phase 2 ships. Example: "Operator prefers terse messages, no apology for missed calls, always include trip charge."',
      },
    },
    required: ['summary'],
  },
};

const ONBOARDER_TOOLS: readonly AgentTool[] = [
  SET_BUSINESS_NAME_TOOL,
  RECORD_SERVICES_TOOL,
  RECORD_WEB_PRESENCE_TOOL,
  RECORD_INBOX_CALENDAR_OAUTH_TOOL,
  SKIP_INBOX_CALENDAR_TOOL,
  PROVISION_PHONE_NUMBER_TOOL,
  RECORD_PORT_IN_REQUEST_TOOL,
  RECORD_STRIPE_CONNECT_TOOL,
  SKIP_STRIPE_CONNECT_TOOL,
  RECORD_QUICKBOOKS_TOOL,
  SKIP_QUICKBOOKS_TOOL,
  COMPLETE_ONBOARDING_TOOL,
];

// The onboarder is the unique role that mutates tenant state directly
// rather than queueing actions for review — the operator IS the
// principal during onboarding, so there's no review queue for "did
// you tell us your business name?". Catalog entry has the tools as
// metadata and zero actions; the constraints list documents the
// special status.
registerRole({
  id: 'onboarder',
  privilegeClass: 'doer',
  directability: 'principal_only',
  description:
    'Walks a freshly-signed-up operator through the eight-step v0.5 self-serve onboarding flow. Pre-Phase-1: tools mutate tenant state directly rather than queue actions, because the operator is the principal driving the flow.',
  promptPath: 'src/agents/prompts/onboarder.md',
  tools: ONBOARDER_TOOLS.map((t) => ({
    kind: 'read' as const,
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  })),
  actions: [],
  constraints: [
    {
      description:
        'Onboarder runs pre-Phase-1: customer-facing actions are not yet shipping. The hypervisor is bypassed for the onboarder because there are no customer-facing side effects to gate.',
      enforcement: 'phase',
    },
    {
      description:
        'Onboarder tools mutate state directly (set tenant name, record services, etc.). The audit trail is the events log + onboarding step_data, not the actions table.',
      enforcement: 'role_permission',
    },
  ],
});

// Phone provisioning is wrapped behind a small interface so the
// onboarder doesn't need to know about Telnyx specifics. Tests pass a
// stub; production wires the real RestTelnyxProvisioningClient via
// buildApp. 'disabled' (or undefined) means "no provisioner configured" —
// the tool records the operator's preference for later manual provision.
export interface PhoneProvisionerArgs {
  readonly tenantId: TenantId;
  readonly areaCode: string | null;
}
export interface PhoneProvisionerResult {
  readonly phoneNumber: string;
  readonly alreadyProvisioned: boolean;
}
export type PhoneProvisioner = (args: PhoneProvisionerArgs) => Promise<PhoneProvisionerResult>;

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
  // Optional injection points so tests can stub external work.
  // pricingBootstrapScraper overrides the default real-HTTP scraper that
  // step 3's auto-trigger uses; pass it 'disabled' to skip the trigger
  // entirely (tests that don't care about pricing-bootstrap mechanics).
  readonly pricingBootstrapScraper?: Scraper | 'disabled';
  // pricingBootstrapEnqueue, when set, takes priority over the inline
  // scraper path: instead of running runPricingBootstrap inline, the
  // onboarder enqueues a pg-boss job that the scheduler process picks
  // up. Production wires this via makeBossEnqueue; tests pass a stub
  // recorder. 'disabled' on the scraper still suppresses both paths.
  readonly pricingBootstrapEnqueue?: PricingBootstrapEnqueue;
  // phoneProvisioner backs step 5. When 'disabled' or absent, the
  // tool records the operator's preference for later manual provision
  // (v0.5 concierge default). When set, the tool calls it and persists
  // the resulting phone number.
  readonly phoneProvisioner?: PhoneProvisioner | 'disabled';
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
  // Surface the detected vertical (captured in step 2) to later steps
  // so the rehearsal in step 8 can pick a vertical-appropriate
  // customer message and the questions in step 3+ can specialize.
  const vertical = readVertical(state);
  const prompt = (await loadOnboarderPrompt()).concat(
    `\n\n## Current step\n\nYou are at step ${state.currentStep} of 8. All eight steps are wired — pick the tool that matches the current step. complete_onboarding (step 8) is the terminal commitment.\n`,
    vertical
      ? `\n\n## Detected vertical\n\nThis tenant's vertical is **${vertical}**. Use that to pick vertical-appropriate questions in step 3 (e.g., HVAC operators care about refrigerant license; groomers about boarding policy) and a vertical-appropriate customer message in the step-8 rehearsal.\n`
      : '\n',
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
    const ctx: DispatchContext = { transport: args.transport };
    if (args.pricingBootstrapScraper !== undefined) {
      Object.assign(ctx, { pricingBootstrapScraper: args.pricingBootstrapScraper });
    }
    if (args.pricingBootstrapEnqueue !== undefined) {
      Object.assign(ctx, { pricingBootstrapEnqueue: args.pricingBootstrapEnqueue });
    }
    if (args.phoneProvisioner !== undefined) {
      Object.assign(ctx, { phoneProvisioner: args.phoneProvisioner });
    }
    const dispatched = await dispatchTool(args.tenantId, toolUse.toolName, toolUse.input, ctx);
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

interface DispatchContext {
  readonly transport: AgentTransport;
  readonly pricingBootstrapScraper?: Scraper | 'disabled';
  readonly pricingBootstrapEnqueue?: PricingBootstrapEnqueue;
  readonly phoneProvisioner?: PhoneProvisioner | 'disabled';
  // Signet for OAuth credential lookups (step 4, 6, 7). Defaults to
  // getSignet() — tests can inject an in-memory stub.
  readonly signet?: SignetClient;
}

async function dispatchTool(
  tenantId: TenantId,
  name: string,
  input: Readonly<Record<string, unknown>>,
  ctx: DispatchContext,
): Promise<DispatchedTool> {
  switch (name) {
    case 'set_business_name':
      return setBusinessName(tenantId, input);
    case 'record_services':
      return recordServices(tenantId, input);
    case 'record_web_presence':
      return recordWebPresence(tenantId, input, ctx);
    case 'record_inbox_calendar_oauth':
      return recordInboxCalendarOauth(tenantId, input, ctx);
    case 'skip_inbox_calendar':
      return skipInboxCalendar(tenantId, input);
    case 'provision_phone_number':
      return provisionPhoneNumber(tenantId, input, ctx);
    case 'record_port_in_request':
      return recordPortInRequest(tenantId, input);
    case 'record_stripe_connect':
      return recordStripeConnect(tenantId, input, ctx);
    case 'skip_stripe_connect':
      return skipStripeConnect(tenantId, input);
    case 'record_quickbooks':
      return recordQuickbooks(tenantId, input, ctx);
    case 'skip_quickbooks':
      return skipQuickbooks(tenantId, input);
    case 'complete_onboarding':
      return completeOnboarding(tenantId, input);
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
  const vertical = normalizeVertical(input.vertical);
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
  const stepData: Record<string, unknown> = { rawText, services, vertical };
  const state = await recordStepCompletion(tenantId, {
    step: 2,
    stepData,
    nextStep: next,
  });

  // Persist the vertical canonically + seed a draft public profile.
  // Best-effort: a failure here MUST NOT roll back the step. We log
  // and continue — the operator already has a working onboarding
  // flow without the seeded profile. Future support tickets can
  // file these manually if they ever fire.
  try {
    const { setTenantVertical } = await import('../persistence/tenant-vertical.js');
    const { seedPublicProfileFromVertical } = await import(
      '../persistence/tenant-public-profile-seeder.js'
    );
    const verticalResult = await setTenantVertical(tenantId, vertical);
    await seedPublicProfileFromVertical(tenantId, verticalResult.writtenId);
  } catch (err) {
    const { logger } = await import('../observability/logger.js');
    logger.warn(
      {
        tenantId,
        vertical,
        err: err instanceof Error ? err.message : String(err),
      },
      'recordServices: vertical-template seeding failed; step 2 still completed',
    );
  }

  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 2,
      nextStep: next,
      detail: { services, vertical },
    },
    state,
  };
}

// Normalize the vertical label to a clean snake_case string. Defaults
// to 'general_services' when the agent omitted or sent something
// nonsensical — avoids storing empty strings in step_data.
function normalizeVertical(value: unknown): string {
  const raw = readString(value)?.trim().toLowerCase();
  if (!raw) return 'general_services';
  const cleaned = raw.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : 'general_services';
}

// Pulls the vertical out of step_data['2'] if step 2 has run, otherwise
// returns null. The agent uses this to specialize prompts in steps 3+.
function readVertical(state: TenantOnboardingState): string | null {
  const step2 = state.stepData['2'];
  if (!step2 || typeof step2 !== 'object') return null;
  const v = (step2 as Record<string, unknown>).vertical;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

async function recordWebPresence(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  ctx: DispatchContext,
): Promise<DispatchedTool> {
  const websiteUrl = normalizeWebsiteUrl(input.websiteUrl);
  const currentPhone = readString(input.currentPhone)?.trim() || null;
  const businessHours = readString(input.businessHours)?.trim();
  const summary = readString(input.summary) ?? 'Web-presence info saved.';
  if (!businessHours) {
    return {
      summary: 'I needed at least your business hours for step 3. What hours do you usually work?',
      payload: null,
      state: null,
    };
  }
  const next: OnboardingStep = 4;
  const stepData: Record<string, unknown> = { businessHours };
  if (websiteUrl) stepData.websiteUrl = websiteUrl;
  if (currentPhone) stepData.currentPhone = currentPhone;
  const state = await recordStepCompletion(tenantId, {
    step: 3,
    stepData,
    nextStep: next,
  });

  // The agent's summary promised the operator we'd "read your site for
  // pricing"; this fulfills that promise. Two paths:
  //
  //   1. pricingBootstrapEnqueue set — production. Writes a row to the
  //      pg-boss queue; the scheduler process picks it up. Persistent,
  //      retried on transient failure (Telnyx 5xx, scrape timeout).
  //   2. No enqueue — inline fire-and-forget via runPricingBootstrap
  //      with the optional Scraper override. Used by tests and dev
  //      environments without a running scheduler.
  //
  // 'disabled' on the scraper field suppresses both paths — for tests
  // that don't want the side effect.
  if (websiteUrl && ctx.pricingBootstrapScraper !== 'disabled') {
    if (ctx.pricingBootstrapEnqueue) {
      try {
        await ctx.pricingBootstrapEnqueue({
          tenantId,
          websiteUrl,
          correlationId: null,
        });
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err), tenantId, websiteUrl },
          'failed to enqueue pricing-bootstrap job',
        );
      }
    } else {
      void triggerPricingBootstrap(tenantId, websiteUrl, ctx);
    }
  }

  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 3,
      nextStep: next,
      detail: stepData,
    },
    state,
  };
}

async function triggerPricingBootstrap(
  tenantId: TenantId,
  websiteUrl: string,
  ctx: DispatchContext,
): Promise<void> {
  // The inline path needs a real scraper, but agents/ must not import the
  // web-scrape adapter (GAP-F-010). The concrete scraper is therefore
  // injected via DispatchContext. Production always takes the enqueue path
  // (the jobs worker wires scrapeWebsite); this inline branch only runs in
  // dev/test, where a Scraper is injected. With no injected scraper there
  // is nothing to run — skip rather than reach into the adapter layer.
  if (!ctx.pricingBootstrapScraper || ctx.pricingBootstrapScraper === 'disabled') {
    logger.info(
      { tenantId, websiteUrl },
      'pricing-bootstrap inline trigger skipped: no scraper injected and no enqueue configured',
    );
    return;
  }
  const scraper = ctx.pricingBootstrapScraper;
  try {
    const tenant = await getTenantById(tenantId);
    if (!tenant) return;
    await runPricingBootstrap({
      transport: ctx.transport,
      scraper,
      input: {
        tenantId,
        operatorBusinessName: tenant.name,
        websiteUrl,
        invoiceSamples: [],
        correlationId: null,
      },
    });
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), tenantId, websiteUrl },
      'pricing-bootstrap auto-trigger from onboarding failed',
    );
  }
}

async function recordInboxCalendarOauth(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  ctx: DispatchContext,
): Promise<DispatchedTool> {
  const summary = readString(input.summary) ?? 'Inbox + calendar connected.';
  const signet = ctx.signet ?? getSignet();
  const accessToken = await signet.get(tenantId, 'google', 'oauth_access_token');
  if (!accessToken) {
    return {
      summary:
        "I don't see the Gmail/Calendar connection yet. Did you finish the OAuth round-trip? If yes, give me a moment and try again — credentials sync after the redirect.",
      payload: null,
      state: null,
    };
  }
  const next: OnboardingStep = 5;
  const stepData = { connectedAt: new Date().toISOString(), source: 'oauth' };
  const state = await recordStepCompletion(tenantId, {
    step: 4,
    stepData,
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 4,
      nextStep: next,
      detail: { connected: true },
    },
    state,
  };
}

async function skipInboxCalendar(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  const reason = readString(input.reason)?.trim() || 'unspecified';
  const summary = readString(input.summary) ?? 'Skipping inbox + calendar for now.';
  const next: OnboardingStep = 5;
  const stepData = { skipped: true, reason };
  const state = await recordStepCompletion(tenantId, {
    step: 4,
    stepData,
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 4,
      nextStep: next,
      detail: stepData,
    },
    state,
  };
}

async function provisionPhoneNumber(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  ctx: DispatchContext,
): Promise<DispatchedTool> {
  const areaCode = readAreaCode(input.areaCode);
  const summary = readString(input.summary) ?? 'Phone-number request recorded.';
  const next: OnboardingStep = 6;

  // Concierge path: no provisioner configured (v0.5 default). Record
  // the operator's preference and let the founder run the CLI.
  if (!ctx.phoneProvisioner || ctx.phoneProvisioner === 'disabled') {
    const stepData: Record<string, unknown> = {
      pending: true,
      provisionedManually: false,
    };
    if (areaCode) stepData.areaCode = areaCode;
    const state = await recordStepCompletion(tenantId, {
      step: 5,
      stepData,
      nextStep: next,
    });
    return {
      summary,
      payload: {
        kind: 'onboarding_step_complete',
        step: 5,
        nextStep: next,
        detail: stepData,
      },
      state,
    };
  }

  // Real provisioning path. Failures are surfaced to the operator (no
  // silent swallow): a failed phone provision is the kind of thing
  // the operator needs to know about, not retry silently.
  try {
    const result = await ctx.phoneProvisioner({ tenantId, areaCode });
    const stepData: Record<string, unknown> = {
      pending: false,
      phoneNumber: result.phoneNumber,
      alreadyProvisioned: result.alreadyProvisioned,
    };
    if (areaCode) stepData.areaCode = areaCode;
    const state = await recordStepCompletion(tenantId, {
      step: 5,
      stepData,
      nextStep: next,
    });
    return {
      summary,
      payload: {
        kind: 'onboarding_step_complete',
        step: 5,
        nextStep: next,
        detail: { phoneNumber: result.phoneNumber },
      },
      state,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ err: message, tenantId, areaCode }, 'phone provisioning from onboarding failed');
    return {
      summary: `I tried to provision your number${
        areaCode ? ` in area code ${areaCode}` : ''
      } but Telnyx came back with: ${message}. Want to try again, pick a different area code, or skip for now?`,
      payload: null,
      state: null,
    };
  }
}

// Validate the area code: three digits, US convention. Anything else
// becomes null and the provisioner picks a number from anywhere.
function readAreaCode(value: unknown): string | null {
  const s = readString(value)?.trim();
  if (!s) return null;
  return /^\d{3}$/.test(s) ? s : null;
}

// Step 5 alternative: capture the operator's port-in intent. The founder
// runs the actual Telnyx port-in process out-of-band; this tool just
// records the request and advances the cursor.
async function recordPortInRequest(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  const currentNumber = normalizeE164(input.currentNumber);
  const currentCarrier = readString(input.currentCarrier)?.trim() || null;
  const summary = readString(input.summary) ?? 'Port-in request recorded.';
  if (!currentNumber) {
    return {
      summary:
        "I couldn't read a phone number in E.164 form (looks like +15555550199). What's the number you want to port?",
      payload: null,
      state: null,
    };
  }
  const next: OnboardingStep = 6;
  const stepData: Record<string, unknown> = {
    portIn: true,
    currentNumber,
    portStatus: 'pending_founder_action',
    requestedAt: new Date().toISOString(),
  };
  if (currentCarrier) stepData.currentCarrier = currentCarrier;
  const state = await recordStepCompletion(tenantId, {
    step: 5,
    stepData,
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 5,
      nextStep: next,
      detail: stepData,
    },
    state,
  };
}

// Light E.164 normalization: strip non-digits, prepend +1 if it looks
// like a 10-digit US number, and require + prefix on output. Returns
// null when we can't make sense of the input — the tool refuses rather
// than persist garbage that the founder will have to fix later.
function normalizeE164(value: unknown): string | null {
  const raw = readString(value)?.trim();
  if (!raw) return null;
  if (/^\+1\d{10}$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, '');
  if (/^1\d{10}$/.test(digits)) return `+${digits}`;
  if (/^\d{10}$/.test(digits)) return `+1${digits}`;
  return null;
}

async function recordStripeConnect(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  ctx: DispatchContext,
): Promise<DispatchedTool> {
  const summary = readString(input.summary) ?? 'Stripe connected.';
  const signet = ctx.signet ?? getSignet();
  const cred = await signet.get(tenantId, 'stripe', 'connected_account_id');
  if (!cred) {
    return {
      summary:
        "I don't see a Stripe Connect account linked yet. Did you finish the Stripe onboarding flow? If you're stuck, want to skip and connect later?",
      payload: null,
      state: null,
    };
  }
  const next: OnboardingStep = 7;
  const stepData = {
    connectedAccountId: cred.value,
    connectedAt: new Date().toISOString(),
    source: 'oauth',
  };
  const state = await recordStepCompletion(tenantId, {
    step: 6,
    stepData,
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 6,
      nextStep: next,
      detail: { connected: true },
    },
    state,
  };
}

async function skipStripeConnect(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  const reason = readString(input.reason)?.trim() || 'unspecified';
  const summary = readString(input.summary) ?? 'Skipping Stripe Connect for now.';
  const next: OnboardingStep = 7;
  const stepData = { skipped: true, reason };
  const state = await recordStepCompletion(tenantId, {
    step: 6,
    stepData,
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 6,
      nextStep: next,
      detail: stepData,
    },
    state,
  };
}

async function recordQuickbooks(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
  ctx: DispatchContext,
): Promise<DispatchedTool> {
  const summary = readString(input.summary) ?? 'QuickBooks connected.';
  const signet = ctx.signet ?? getSignet();
  const cred = await signet.get(tenantId, 'intuit', 'oauth_access_token');
  if (!cred) {
    return {
      summary:
        "I don't see a QuickBooks connection yet. Did you finish the OAuth round-trip? If you'd rather skip QBO entirely, just say so.",
      payload: null,
      state: null,
    };
  }
  const next: OnboardingStep = 8;
  const stepData = { connectedAt: new Date().toISOString(), source: 'oauth' };
  const state = await recordStepCompletion(tenantId, {
    step: 7,
    stepData,
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 7,
      nextStep: next,
      detail: { connected: true },
    },
    state,
  };
}

async function skipQuickbooks(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  const reason = readString(input.reason)?.trim() || 'no_qbo';
  const summary = readString(input.summary) ?? 'No QuickBooks — fine.';
  const next: OnboardingStep = 8;
  const stepData = { skipped: true, reason };
  const state = await recordStepCompletion(tenantId, {
    step: 7,
    stepData,
    nextStep: next,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 7,
      nextStep: next,
      detail: stepData,
    },
    state,
  };
}

// Terminal step: mark unwired intermediate steps as 'skipped' and stamp
// step 8 as complete. completedAt gets set on step 8, which is the
// signal that flips the tenant out of onboarding (per
// recordStepCompletion's terminal-step rule).
async function completeOnboarding(
  tenantId: TenantId,
  input: Readonly<Record<string, unknown>>,
): Promise<DispatchedTool> {
  const summary = readString(input.summary) ?? "You're set up. Phase 1 is on.";
  const rehearsalNotes = readString(input.rehearsalNotes)?.trim() || null;

  // Walk through steps 4-7, recording each as skipped — UNLESS it's
  // already been completed (e.g. step 5 if the operator provisioned a
  // phone number). Re-recording a completed step would clobber its
  // step_data with the skipped marker. As steps 4, 6, 7 wire up in
  // later slices, this list shrinks naturally.
  const before = await ensureOnboardingState(tenantId);
  const completed = new Set(before.completedSteps);
  const skippedSteps: OnboardingStep[] = [];
  for (const step of [4, 5, 6, 7] as const) {
    if (completed.has(step)) continue;
    skippedSteps.push(step);
    await recordStepCompletion(tenantId, {
      step,
      stepData: { skipped: true, reason: 'unwired_in_v05' },
      nextStep: (step + 1) as OnboardingStep,
    });
  }

  // Stamp step 8. completedAt is set by recordStepCompletion when
  // step === 8 and completed_at is currently null.
  const stepData: Record<string, unknown> = { phase1Active: true };
  if (rehearsalNotes) stepData.rehearsalNotes = rehearsalNotes;
  const state = await recordStepCompletion(tenantId, {
    step: 8,
    stepData,
    nextStep: 8,
  });
  return {
    summary,
    payload: {
      kind: 'onboarding_step_complete',
      step: 8,
      nextStep: 8,
      detail: { completed: true, skippedSteps },
    },
    state,
  };
}

// Light-touch URL normalization. If the operator typed a bare domain
// ("acmeplumbing.com"), tack on https://. Anything that doesn't parse
// becomes null and gets dropped — we don't want to persist garbage.
//
// Syntactic SSRF guard (SEQ2): the hostname must be publicly routable —
// reject loopback/private/link-local/CGNAT/metadata IP literals, known
// internal names (localhost, metadata.google.internal), and bare
// single-label names. This runs in agents/ (which cannot import the
// adapters SSRF fetch wrapper), so it uses the PURE domain classifier;
// the authoritative DNS-based defense runs later in ssrfSafeFetch when
// the pricing-bootstrap job actually fetches the site.
export function normalizeWebsiteUrl(value: unknown): string | null {
  const s = readString(value)?.trim();
  if (!s) return null;
  const candidate = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(candidate);
    if (!isPubliclyRoutableHostname(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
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
