// Pricing-bootstrap agent end-to-end with stubs for both transports it
// touches (LLM + scraper). Real Postgres for the action persistence.
//
// We avoid the network in two places: a StubScraper hands the agent
// canned ScrapedPages, and a StubTransport hands it canned tool calls.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  ScrapeArgs,
  ScrapeResult,
  ScrapedPage,
} from '../../../src/adapters/web-scrape/index.js';
import { type InvoiceSample, runPricingBootstrap } from '../../../src/agents/pricing-bootstrap.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

class StubTransport implements AgentTransport {
  receivedSystem: string | undefined;
  receivedUser: string | undefined;
  constructor(private readonly response: AgentTurnResult) {}
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.receivedSystem = args.systemPrompt;
    this.receivedUser = args.userText;
    return this.response;
  }
}

function turnWithToolUse(
  toolName: string,
  input: Record<string, unknown>,
  text: string | null = null,
): AgentTurnResult {
  return {
    toolUses: [{ toolName, input }],
    text,
    stopReason: 'tool_use',
    usage: { inputTokens: 1200, outputTokens: 300 },
  };
}

function makeStubScraper(result: ScrapeResult): (args: ScrapeArgs) => Promise<ScrapeResult> {
  return async (_args) => result;
}

function makePage(url: string, title: string, text: string): ScrapedPage {
  return { url, title, text, fetchedAt: new Date(), httpStatus: 200 };
}

describe('runPricingBootstrap', () => {
  it('persists a sensitive pending action with the typed proposal in payload and rationale captured', async () => {
    const tenant = await createTestTenant();
    const scrape: ScrapeResult = {
      pages: [
        makePage(
          'https://bobsplumbing.example.com/',
          "Bob's Plumbing",
          "Bob's Plumbing — drain unclog $150, faucet repair starting at $200",
        ),
        makePage(
          'https://bobsplumbing.example.com/services',
          'Services',
          'Drain unclog: $150 flat. Outdoor faucet replacement: $250 plus parts. Hourly rate after 1st hour: $125/hr.',
        ),
      ],
      errors: [],
    };

    const samples: readonly InvoiceSample[] = [
      { description: 'Drain unclog', amountCents: 15_000, unitPriceCents: 15_000, quantity: 1 },
      {
        description: 'Outdoor faucet replacement',
        amountCents: 26_500,
        unitPriceCents: null,
        quantity: null,
      },
    ];

    const transport = new StubTransport(
      turnWithToolUse('propose_pricing_model', {
        currency: 'usd',
        entries: [
          {
            service_name: 'Drain unclog',
            category: 'Plumbing — repair',
            unit: 'flat',
            amount_cents: 15_000,
            amount_min_cents: null,
            amount_max_cents: null,
            notes: null,
            source: 'website',
          },
          {
            service_name: 'Outdoor faucet replacement',
            category: 'Plumbing — install',
            unit: 'flat',
            amount_cents: 25_000,
            amount_min_cents: null,
            amount_max_cents: null,
            notes: 'parts billed separately; one invoice ran $265',
            source: 'website',
          },
          {
            service_name: 'Hourly labor (after 1st hour)',
            category: null,
            unit: 'hourly',
            amount_cents: 12_500,
            amount_min_cents: null,
            amount_max_cents: null,
            notes: null,
            source: 'website',
          },
        ],
        notes:
          'Confirmed against 2 invoice samples. One faucet job ran $15 over flat — note added.',
        model_confidence: 0.85,
        reasoning:
          'Pricing page on the services URL was structured and confirmed by recent invoices.',
      }),
    );

    const { action, decision, scrapeResult } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper(scrape),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: "Bob's Plumbing",
        websiteUrl: 'https://bobsplumbing.example.com/',
        invoiceSamples: samples,
        correlationId: null,
      },
    });

    expect(action.actionType).toBe('propose_pricing_model');
    expect(action.proposedBy).toBe('pricing');
    expect(action.reviewClass).toBe('sensitive');
    expect(action.disposition).toBe('pending');
    expect(decision.kind).toBe('queue');
    expect(scrapeResult.pages).toHaveLength(2);

    // Payload structure preserved + currency uppercased
    const payload = action.payload as Record<string, unknown>;
    expect(payload.currency).toBe('USD');
    expect(payload.invoiceSampleSize).toBe(2);
    expect(payload.scrapeUrls).toEqual([
      'https://bobsplumbing.example.com/',
      'https://bobsplumbing.example.com/services',
    ]);
    expect(payload.modelConfidence).toBe(0.85);
    const entries = payload.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(3);
    expect(entries[0]?.serviceName).toBe('Drain unclog');
    expect(entries[0]?.amountCents).toBe(15_000);
    expect(entries[2]?.unit).toBe('hourly');

    // Rationale carries hypervisor + token + source-counts for audit
    const rationale = action.rationale as Record<string, unknown>;
    expect(rationale.hypervisor_decision).toBe('queue');
    expect(rationale.scrape_pages).toBe(2);
    expect(rationale.scrape_errors).toBe(0);
    expect(rationale.invoice_samples).toBe(2);
    expect(rationale.tokens_in).toBe(1200);
    expect(rationale.tokens_out).toBe(300);
  });

  it('renders both scraped page text and invoice samples into the user message the LLM sees', async () => {
    const tenant = await createTestTenant();
    const scrape: ScrapeResult = {
      pages: [
        makePage(
          'https://x.example.com/rates',
          'Rates',
          'Service call $99. Hourly $150/hr after first hour.',
        ),
      ],
      errors: [{ url: 'https://x.example.com/old', error: 'HTTP 404' }],
    };
    const samples: readonly InvoiceSample[] = [
      { description: 'Service call', amountCents: 9900, unitPriceCents: 9900, quantity: 1 },
    ];
    const transport = new StubTransport(
      turnWithToolUse('propose_pricing_model', {
        currency: 'USD',
        entries: [
          {
            service_name: 'Service call',
            unit: 'flat',
            amount_cents: 9900,
            source: 'website',
          },
        ],
        model_confidence: 0.7,
        reasoning: 'Tiny site, one matching invoice.',
      }),
    );

    await runPricingBootstrap({
      transport,
      scraper: makeStubScraper(scrape),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'X Co',
        websiteUrl: 'https://x.example.com/',
        invoiceSamples: samples,
        correlationId: null,
      },
    });

    expect(transport.receivedUser).toContain('https://x.example.com/rates');
    expect(transport.receivedUser).toContain('Service call $99');
    expect(transport.receivedUser).toContain('Pages we could not retrieve');
    expect(transport.receivedUser).toContain('https://x.example.com/old');
    expect(transport.receivedUser).toContain('Recent invoice samples (n=1)');
    expect(transport.receivedUser).toContain('$99.00');
    expect(transport.receivedSystem).toContain('X Co');
  });

  it('flag_insufficient_evidence persists flag_for_human_review with flag_kind set', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(
      turnWithToolUse('flag_insufficient_evidence', {
        reason: 'site is empty and there are no invoices',
      }),
    );

    const { action } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper({ pages: [], errors: [] }),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'Empty Co',
        websiteUrl: 'https://empty.example.com/',
        invoiceSamples: [],
        correlationId: null,
      },
    });

    expect(action.actionType).toBe('flag_for_human_review');
    expect(action.proposedBy).toBe('pricing');
    expect(action.reviewClass).toBe('sensitive');
    const payload = action.payload as Record<string, unknown>;
    expect(payload.reason).toMatch(/empty.*no invoices/);
    expect(payload.flag_kind).toBe('insufficient_evidence');
  });

  it('unknown tool call lands as flag with flag_kind=unknown_tool', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(turnWithToolUse('rogue_tool_name', { whatever: true }));

    const { action } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper({
        pages: [makePage('https://r.example.com/', 'R', 'rogue')],
        errors: [],
      }),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'R Co',
        websiteUrl: 'https://r.example.com/',
        invoiceSamples: [],
        correlationId: null,
      },
    });

    expect(action.actionType).toBe('flag_for_human_review');
    expect((action.payload as Record<string, unknown>).flag_kind).toBe('unknown_tool');
  });

  it('rejects a non-ISO-4217 currency and falls back to USD', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(
      turnWithToolUse('propose_pricing_model', {
        currency: 'btc',
        entries: [
          { service_name: 'Service call', unit: 'flat', amount_cents: 100, source: 'website' },
        ],
        model_confidence: 0.5,
        reasoning: 'r',
      }),
    );

    const { action } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper({
        pages: [makePage('https://b.example.com/', 'B', 'b')],
        errors: [],
      }),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'B',
        websiteUrl: 'https://b.example.com/',
        invoiceSamples: [],
        correlationId: null,
      },
    });

    expect((action.payload as Record<string, unknown>).currency).toBe('USD');
  });

  it('coerces stringified integer cents into numbers', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(
      turnWithToolUse('propose_pricing_model', {
        currency: 'USD',
        entries: [
          {
            service_name: 'Stringified',
            unit: 'flat',
            amount_cents: '15000',
            source: 'website',
          },
        ],
        model_confidence: 0.5,
        reasoning: 'r',
      }),
    );

    const { action } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper({
        pages: [makePage('https://s.example.com/', 'S', 's')],
        errors: [],
      }),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'S',
        websiteUrl: 'https://s.example.com/',
        invoiceSamples: [],
        correlationId: null,
      },
    });

    const entries = (action.payload as Record<string, unknown>).entries as Array<
      Record<string, unknown>
    >;
    expect(entries[0]?.amountCents).toBe(15_000);
  });

  it('accepts an empty entries[] proposal — operator can still review', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(
      turnWithToolUse('propose_pricing_model', {
        currency: 'USD',
        entries: [],
        model_confidence: 0.2,
        reasoning: 'site has no posted prices and the invoice samples are too few to infer',
      }),
    );

    const { action } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper({
        pages: [makePage('https://e.example.com/', 'E', 'about us')],
        errors: [],
      }),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'E',
        websiteUrl: 'https://e.example.com/',
        invoiceSamples: [],
        correlationId: null,
      },
    });

    expect(action.actionType).toBe('propose_pricing_model');
    const payload = action.payload as Record<string, unknown>;
    expect((payload.entries as unknown[]).length).toBe(0);
    expect(payload.modelConfidence).toBe(0.2);
  });

  it('drops malformed entries instead of failing the whole proposal', async () => {
    const tenant = await createTestTenant();
    const transport = new StubTransport(
      turnWithToolUse('propose_pricing_model', {
        currency: 'USD',
        entries: [
          { service_name: 'Good', unit: 'flat', amount_cents: 5000, source: 'website' },
          { service_name: 'No unit' /* missing unit */, source: 'website' },
          { unit: 'flat', source: 'website' /* missing service_name */ },
          { service_name: 'Bad source', unit: 'flat', source: 'gossip' },
        ],
        model_confidence: 0.5,
        reasoning: 'mixed quality',
      }),
    );

    const { action } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper({
        pages: [makePage('https://q.example.com/', 'Q', 'pricing list')],
        errors: [],
      }),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'Q Co',
        websiteUrl: 'https://q.example.com/',
        invoiceSamples: [],
        correlationId: null,
      },
    });

    const entries = (action.payload as Record<string, unknown>).entries as Array<
      Record<string, unknown>
    >;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.serviceName).toBe('Good');
  });

  it('correlationId threads through to the persisted action', async () => {
    const tenant = await createTestTenant();
    const correlationId = '00000000-0000-0000-0000-0000000000fe';
    const transport = new StubTransport(
      turnWithToolUse('propose_pricing_model', {
        currency: 'USD',
        entries: [{ service_name: 'X', unit: 'flat', amount_cents: 100, source: 'website' }],
        model_confidence: 0.6,
        reasoning: 'r',
      }),
    );

    const { action } = await runPricingBootstrap({
      transport,
      scraper: makeStubScraper({
        pages: [makePage('https://c.example.com/', 'C', 'x')],
        errors: [],
      }),
      input: {
        tenantId: tenant.id,
        operatorBusinessName: 'C',
        websiteUrl: 'https://c.example.com/',
        invoiceSamples: [],
        correlationId,
      },
    });

    expect(action.correlationId).toBe(correlationId);
  });
});
