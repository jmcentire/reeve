// Onboarder agent. Walks a freshly-signed-up operator through the
// eight-step v0.5 self-serve onboarding flow (see
// docs/onboarding-flow-design.md). Steps 1, 2, 3, 5, and 8 wired
// today (business name, services + vertical, web presence, phone
// number, terminal commitment); steps 4 (Gmail/Calendar OAuth),
// 6 (Stripe Connect), and 7 (QuickBooks) land in later slices.
// complete_onboarding fast-forwards through any still-unwired
// steps without clobbering already-completed step_data.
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
import { logger } from '../observability/logger.js';
import { type ChatTurn, appendChatTurn, listChatTurns } from '../persistence/operator-chat.js';
import { ensureOnboardingState, recordStepCompletion } from '../persistence/tenant-onboarding.js';
import { getTenantById, setTenantName } from '../persistence/tenants.js';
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
  PROVISION_PHONE_NUMBER_TOOL,
  COMPLETE_ONBOARDING_TOOL,
];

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
    `\n\n## Current step\n\nYou are at step ${state.currentStep} of 8. Steps 1-3 wire to dedicated tools; steps 4-7 are not yet wired (call complete_onboarding to fast-forward through them after a brief rehearsal); step 8 is the terminal commitment.\n`,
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
  readonly phoneProvisioner?: PhoneProvisioner | 'disabled';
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
    case 'provision_phone_number':
      return provisionPhoneNumber(tenantId, input, ctx);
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

  // Fire-and-forget pricing-bootstrap. The agent's summary promised the
  // operator we'd "read your site for pricing"; this fulfills that
  // promise asynchronously so the operator can keep moving while the
  // scrape + LLM extraction run. The result lands as a
  // propose_pricing_model action in the review queue. Failures
  // (network, LLM, parse) are logged and swallowed — onboarding
  // progress must not depend on a scrape succeeding.
  //
  // v0.5 limitation: fire-and-forget without retries. If the server
  // restarts mid-scrape, the work is lost. Promoting this to a
  // pg-boss job with proper retry semantics is the v0.6 follow-up.
  if (websiteUrl && ctx.pricingBootstrapScraper !== 'disabled') {
    void triggerPricingBootstrap(tenantId, websiteUrl, ctx);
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
  try {
    const tenant = await getTenantById(tenantId);
    if (!tenant) return;
    const runArgs: Parameters<typeof runPricingBootstrap>[0] = {
      transport: ctx.transport,
      input: {
        tenantId,
        operatorBusinessName: tenant.name,
        websiteUrl,
        invoiceSamples: [],
        correlationId: null,
      },
    };
    if (ctx.pricingBootstrapScraper && ctx.pricingBootstrapScraper !== 'disabled') {
      Object.assign(runArgs, { scraper: ctx.pricingBootstrapScraper });
    }
    await runPricingBootstrap(runArgs);
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), tenantId, websiteUrl },
      'pricing-bootstrap auto-trigger from onboarding failed',
    );
  }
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
function normalizeWebsiteUrl(value: unknown): string | null {
  const s = readString(value)?.trim();
  if (!s) return null;
  const candidate = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(candidate);
    if (u.hostname.length === 0 || !u.hostname.includes('.')) return null;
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
