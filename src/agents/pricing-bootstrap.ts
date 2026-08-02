// Pricing-bootstrap agent role. Reads the operator's website (via an
// INJECTED web scraper — the agent never imports the adapter directly,
// per the GAP-F-010 module boundary), optionally cross-references recent
// invoice line items, and proposes a structured pricing model. The proposal lands
// as a queued action of type `propose_pricing_model` for operator
// review — never auto-shipped, even in Phase 3 (sensitive review class).
//
// Phase 1 v0: every action queues. The agent's role is to *propose*
// with enough rationale that the operator can confirm or correct
// quickly. Operator edits are the apprentice's training signal in v0.5+.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { PricingEntry, PricingProposal } from '../domain/pricing.js';
import { type CatalogActionSpec, registerRole } from '../domain/role-catalog.js';
import type { TenantId } from '../domain/types.js';
import type { ScrapeResult, Scraper } from '../domain/web-scrape.js';
import {
  type Decision,
  type ReviewClass,
  classifyAction,
  decide,
  getCurrentPhase,
} from '../hypervisor/index.js';
import { type Action, createAction } from '../persistence/actions.js';
import { getSignet } from '../signet/stub.js';
import type { AgentTool, AgentTransport } from './runtime.js';

const PROPOSE_PRICING_MODEL_TOOL: AgentTool = {
  name: 'propose_pricing_model',
  description:
    'Propose a structured pricing model for the operator to review. Operator will confirm or edit before it becomes the source of truth.',
  inputSchema: {
    type: 'object',
    properties: {
      currency: {
        type: 'string',
        description: "ISO 4217 code, e.g. 'USD'. Default to USD if unclear.",
      },
      entries: {
        type: 'array',
        description: 'One entry per advertised service.',
        items: {
          type: 'object',
          properties: {
            service_name: { type: 'string' },
            category: { type: ['string', 'null'] },
            unit: {
              type: 'string',
              enum: ['flat', 'hourly', 'per_unit', 'by_quote'],
            },
            amount_cents: { type: ['integer', 'null'] },
            amount_min_cents: { type: ['integer', 'null'] },
            amount_max_cents: { type: ['integer', 'null'] },
            notes: { type: ['string', 'null'] },
            source: {
              type: 'string',
              enum: ['website', 'invoice_history', 'inferred'],
            },
          },
          required: ['service_name', 'unit', 'source'],
        },
      },
      notes: {
        type: ['string', 'null'],
        description:
          'Model-level notes the operator should see (gaps, inconsistencies, surprises).',
      },
      model_confidence: {
        type: 'number',
        description: '0..1 self-reported confidence. Anchor to evidence quality.',
      },
      reasoning: {
        type: 'string',
        description:
          'Short paragraph: what pages you read, how many invoices you considered, what stood out.',
      },
    },
    required: ['currency', 'entries', 'model_confidence', 'reasoning'],
  },
};

const FLAG_INSUFFICIENT_EVIDENCE_TOOL: AgentTool = {
  name: 'flag_insufficient_evidence',
  description:
    'Use when the website was unreachable or yielded no pricing-relevant content and there are no invoices to infer from. Do not propose a model from nothing.',
  inputSchema: {
    type: 'object',
    properties: {
      reason: { type: 'string' },
    },
    required: ['reason'],
  },
};

const PRICING_BOOTSTRAP_TOOLS: readonly AgentTool[] = [
  PROPOSE_PRICING_MODEL_TOOL,
  FLAG_INSUFFICIENT_EVIDENCE_TOOL,
];

const ACTION_CATALOG: readonly CatalogActionSpec[] = [
  {
    kind: 'action',
    type: 'propose_pricing_model',
    reviewClass: 'sensitive',
    category: 'financial',
    // Activated at decide-time by the review-queue route via
    // activatePricingModelFromAction — there is no vendor to call,
    // so this is not a 'shipper' dispatch.
    dispatch: 'on_decide',
    name: PROPOSE_PRICING_MODEL_TOOL.name,
    description: PROPOSE_PRICING_MODEL_TOOL.description,
    inputSchema: PROPOSE_PRICING_MODEL_TOOL.inputSchema,
  },
];

registerRole({
  id: 'pricing',
  privilegeClass: 'doer',
  directability: 'subsystem',
  description:
    "Bootstraps a pricing model from the operator's website + recent invoice samples. Proposes a structured catalog (services, units, amounts, source citations); operator approves or edits in the review queue. Always sensitive — pricing affects every future quote and collections decision.",
  promptPath: 'src/agents/prompts/pricing-bootstrap.md',
  tools: [],
  actions: ACTION_CATALOG,
  constraints: [
    {
      description:
        'propose_pricing_model is sensitive baseline — never auto-ships, even in Phase 3. The advertised model affects every downstream quote.',
      enforcement: 'phase',
    },
    {
      description:
        "Tenant pricing_min_amount policy rejects send_quote proposals below the floor. The pricing agent's proposed prices feed quotes; operators set the floor as a guardrail.",
      enforcement: 'tenant_policy',
      key: 'pricing_min_amount',
    },
  ],
});

let cachedPrompt: string | undefined;

async function loadPrompt(): Promise<string> {
  if (cachedPrompt !== undefined) return cachedPrompt;
  const promptUrl = new URL('./prompts/pricing-bootstrap.md', import.meta.url);
  cachedPrompt = await readFile(fileURLToPath(promptUrl), 'utf8');
  return cachedPrompt;
}

// Invoice line samples the agent uses for cross-reference. Caller
// (the bootstrap orchestrator) is responsible for picking samples;
// this agent doesn't decide what's representative.
export interface InvoiceSample {
  readonly description: string;
  readonly amountCents: number;
  readonly unitPriceCents: number | null;
  readonly quantity: number | null;
}

export interface PricingBootstrapInput {
  readonly tenantId: TenantId;
  readonly operatorBusinessName: string;
  readonly websiteUrl: string;
  readonly invoiceSamples: readonly InvoiceSample[];
  readonly correlationId: string | null;
}

// The injectable scraper signature (Scraper) is defined in
// domain/web-scrape.ts and re-exported here for existing importers
// (the onboarder threads a Scraper through its DispatchContext).
export type { Scraper };

export interface PricingBootstrapRunArgs {
  readonly transport: AgentTransport;
  // Required: the agent cannot construct the real fetch-based scraper
  // (that lives in adapters/, which agents/ must not import). The jobs
  // layer wires the concrete scrapeWebsite; tests inject a stub.
  readonly scraper: Scraper;
  readonly input: PricingBootstrapInput;
}

export interface PricingBootstrapRunResult {
  readonly action: Action;
  readonly decision: Decision;
  readonly scrapeResult: ScrapeResult;
}

export async function runPricingBootstrap(
  args: PricingBootstrapRunArgs,
): Promise<PricingBootstrapRunResult> {
  const { transport, input, scraper } = args;

  const scrapeResult = await scraper({ startUrl: input.websiteUrl });

  const prompt = (await loadPrompt()).replace('{{operator_name}}', input.operatorBusinessName);
  const userText = buildUserContext(input, scrapeResult);

  const turn = await transport.run({
    systemPrompt: prompt,
    userText,
    tools: PRICING_BOOTSTRAP_TOOLS,
  });

  const toolUse = turn.toolUses[0];
  if (!toolUse) {
    return persistFlagged(
      input,
      scrapeResult,
      'no tool call returned by the agent',
      'no_tool_call',
      turn,
    );
  }

  if (toolUse.toolName === 'flag_insufficient_evidence') {
    const reason = readString(toolUse.input.reason) ?? 'agent flagged insufficient evidence';
    return persistFlagged(input, scrapeResult, reason, 'insufficient_evidence', turn);
  }

  if (toolUse.toolName === 'propose_pricing_model') {
    return persistProposal(input, scrapeResult, toolUse.input, turn);
  }

  return persistFlagged(
    input,
    scrapeResult,
    `agent called unknown tool: ${toolUse.toolName}`,
    'unknown_tool',
    turn,
  );
}

function buildUserContext(input: PricingBootstrapInput, scrape: ScrapeResult): string {
  const parts: string[] = [];
  parts.push(`## Website pages scraped from ${input.websiteUrl}`);
  if (scrape.pages.length === 0) {
    parts.push('(no pages were retrieved successfully)');
  }
  for (const page of scrape.pages) {
    parts.push('');
    parts.push(`### ${page.url}`);
    if (page.title) parts.push(`Title: ${page.title}`);
    parts.push('');
    parts.push(page.text);
  }
  if (scrape.errors.length > 0) {
    parts.push('');
    parts.push('## Pages we could not retrieve');
    for (const e of scrape.errors) parts.push(`- ${e.url}: ${e.error}`);
  }

  parts.push('');
  parts.push(`## Recent invoice samples (n=${input.invoiceSamples.length})`);
  if (input.invoiceSamples.length === 0) {
    parts.push('(no invoice history available)');
  } else {
    for (const sample of input.invoiceSamples) {
      const unit =
        sample.unitPriceCents !== null && sample.quantity !== null
          ? ` @ ${formatCents(sample.unitPriceCents)} × ${sample.quantity}`
          : '';
      parts.push(`- ${sample.description} — ${formatCents(sample.amountCents)}${unit}`);
    }
  }

  return parts.join('\n');
}

function formatCents(cents: number): string {
  const dollars = (cents / 100).toFixed(2);
  return `$${dollars}`;
}

async function persistProposal(
  input: PricingBootstrapInput,
  scrape: ScrapeResult,
  toolInput: Readonly<Record<string, unknown>>,
  turn: { text: string | null; usage: { inputTokens: number; outputTokens: number } },
): Promise<PricingBootstrapRunResult> {
  const proposal = parseProposalFromToolInput(toolInput, scrape, input.invoiceSamples.length);

  const reviewClass: ReviewClass = classifyAction({
    actionType: 'propose_pricing_model',
    payload: proposal as unknown as Record<string, unknown>,
  });
  const phase = await getCurrentPhase(input.tenantId, 'propose_pricing_model');
  const signetPreflight = await getSignet().preflight({
    tenantId: input.tenantId,
    actionType: 'propose_pricing_model',
  });
  const decision = decide({
    actionType: 'propose_pricing_model',
    reviewClass,
    confidence: proposal.modelConfidence,
    phase,
    signetPreflight,
  });

  const action = await createAction(input.tenantId, {
    proposedBy: 'pricing',
    actionType: 'propose_pricing_model',
    reviewClass,
    confidence: proposal.modelConfidence,
    payload: proposal as unknown as Record<string, unknown>,
    rationale: {
      hypervisor_decision: decision.kind,
      hypervisor_reason: decision.reason,
      agent_reasoning: proposal.reasoning,
      agent_text: turn.text,
      tokens_in: turn.usage.inputTokens,
      tokens_out: turn.usage.outputTokens,
      scrape_pages: scrape.pages.length,
      scrape_errors: scrape.errors.length,
      invoice_samples: input.invoiceSamples.length,
    },
    proposalAuthority: signetPreflight,
    disposition: decision.kind === 'reject' ? 'rejected' : 'pending',
    correlationId: input.correlationId,
  });

  return { action, decision, scrapeResult: scrape };
}

// `flag_kind` preserves the agent-side tool name (or "unknown_tool") so
// operator-side filters can distinguish "I had nothing to work with" from
// "the agent went off-rails" without reading the freetext reason. We
// persist as action_type='flag_for_human_review' rather than a per-agent
// type because the hypervisor's review-class registry only knows the
// generic flag — and the operator review queue treats it uniformly.
type FlagKind = 'insufficient_evidence' | 'unknown_tool' | 'no_tool_call';

async function persistFlagged(
  input: PricingBootstrapInput,
  scrape: ScrapeResult,
  reason: string,
  flagKind: FlagKind,
  turn: { text: string | null; usage: { inputTokens: number; outputTokens: number } },
): Promise<PricingBootstrapRunResult> {
  const reviewClass: ReviewClass = 'sensitive';
  const phase = await getCurrentPhase(input.tenantId, 'flag_for_human_review');
  const signetPreflight = await getSignet().preflight({
    tenantId: input.tenantId,
    actionType: 'flag_for_human_review',
  });
  const decision = decide({
    actionType: 'flag_for_human_review',
    reviewClass,
    confidence: 0,
    phase,
    signetPreflight,
  });
  const action = await createAction(input.tenantId, {
    proposedBy: 'pricing',
    actionType: 'flag_for_human_review',
    reviewClass,
    confidence: 0,
    payload: {
      reason,
      flag_kind: flagKind,
      website_url: input.websiteUrl,
      scrape_pages: scrape.pages.length,
      scrape_errors: scrape.errors.length,
    },
    rationale: {
      hypervisor_decision: decision.kind,
      hypervisor_reason: decision.reason,
      agent_text: turn.text,
      flag_reason: reason,
      flag_kind: flagKind,
      invoice_samples: input.invoiceSamples.length,
    },
    proposalAuthority: signetPreflight,
    disposition: 'pending',
    correlationId: input.correlationId,
  });
  return { action, decision, scrapeResult: scrape };
}

// Parses the LLM's tool-input payload into the typed PricingProposal.
// We don't trust the LLM's shape blindly; missing or wrong-typed fields
// fall back to safe defaults rather than throwing — the operator
// reviews this anyway.
function parseProposalFromToolInput(
  raw: Readonly<Record<string, unknown>>,
  scrape: ScrapeResult,
  invoiceSampleSize: number,
): PricingProposal {
  const entries = Array.isArray(raw.entries)
    ? raw.entries.map(parseEntry).filter((e): e is PricingEntry => e !== null)
    : [];
  const currency = normalizeCurrency(readString(raw.currency));
  const notes = readString(raw.notes);
  const reasoning = readString(raw.reasoning) ?? '';
  const conf = typeof raw.model_confidence === 'number' ? raw.model_confidence : 0;
  const modelConfidence = Math.min(1, Math.max(0, conf));
  return {
    entries,
    currency,
    notes,
    scrapeUrls: scrape.pages.map((p) => p.url),
    invoiceSampleSize,
    modelConfidence,
    reasoning,
  };
}

// Currency normalization with a small allowlist. We don't carry a full
// ISO 4217 registry — the registry changes and a stale list would itself
// become a bug. The allowlist below covers the v0 design-partner pool
// (US-first, CA/MX/UK/AU/NZ/EU possible) and rejects everything else
// (including shape-valid garbage like 'BTC' and 'XXX'). When a non-USD
// operator onboards we add their code here. The operator review screen
// is the second line of defense — but downstream code (apprentice
// training corpus, future quote generation) deserves a real currency,
// not a string the LLM made up.
const ALLOWED_CURRENCIES: ReadonlySet<string> = new Set([
  'USD',
  'CAD',
  'MXN',
  'EUR',
  'GBP',
  'AUD',
  'NZD',
]);

function normalizeCurrency(raw: string | null): string {
  if (!raw) return 'USD';
  const upper = raw.trim().toUpperCase();
  return ALLOWED_CURRENCIES.has(upper) ? upper : 'USD';
}

function parseEntry(raw: unknown): PricingEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const serviceName = readString(r.service_name);
  if (!serviceName) return null;
  const unit = readString(r.unit);
  if (!isPricingUnit(unit)) return null;
  const source = readString(r.source);
  const validSource = source === 'website' || source === 'invoice_history' || source === 'inferred';
  if (!validSource) return null;
  return {
    serviceName,
    category: readString(r.category),
    unit,
    amountCents: readInt(r.amount_cents),
    amountMinCents: readInt(r.amount_min_cents),
    amountMaxCents: readInt(r.amount_max_cents),
    notes: readString(r.notes),
    source,
  };
}

function isPricingUnit(s: string | null): s is 'flat' | 'hourly' | 'per_unit' | 'by_quote' {
  return s === 'flat' || s === 'hourly' || s === 'per_unit' || s === 'by_quote';
}

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return null;
}
