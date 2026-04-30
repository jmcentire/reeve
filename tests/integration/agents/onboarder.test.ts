// Onboarder agent: end-to-end with a stub transport and real Postgres.
// Verifies that step 1 (set_business_name) renames the tenant and
// advances the cursor; step 2 (record_services) captures rawText +
// structured list and advances; idempotent re-runs work; bad input is
// surfaced as a polite refusal that doesn't advance state.

import { afterAll, describe, expect, it } from 'vitest';
import { runOnboarderTurn } from '../../../src/agents/onboarder.js';
import type { Scraper } from '../../../src/agents/pricing-bootstrap.js';
import type {
  AgentTransport,
  AgentTurnArgs,
  AgentTurnResult,
} from '../../../src/agents/runtime.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { getOnboardingState } from '../../../src/persistence/tenant-onboarding.js';
import { getTenantById } from '../../../src/persistence/tenants.js';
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

class ScriptedTransport implements AgentTransport {
  calls: AgentTurnArgs[] = [];
  constructor(private readonly responses: AgentTurnResult[]) {}
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    this.calls.push(args);
    const next = this.responses.shift();
    if (!next) throw new Error('no scripted response left');
    return next;
  }
}

function toolUseResponse(toolName: string, input: Record<string, unknown>): AgentTurnResult {
  return {
    toolUses: [{ toolName, input }],
    text: null,
    stopReason: 'tool_use',
    usage: { inputTokens: 50, outputTokens: 10 },
  };
}

function textResponse(text: string): AgentTurnResult {
  return {
    toolUses: [],
    text,
    stopReason: 'end_turn',
    usage: { inputTokens: 50, outputTokens: 20 },
  };
}

describe('runOnboarderTurn — step 1 (set_business_name)', () => {
  it('renames the tenant, records step 1, advances to step 2', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('set_business_name', {
        name: 'Acme Plumbing',
        summary: 'Got it — Acme Plumbing. Next, what kinds of work do you do?',
      }),
    ]);
    const result = await runOnboarderTurn({
      transport,
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme Plumbing',
    });

    expect(result.state.currentStep).toBe(2);
    expect(result.state.completedSteps).toEqual([1]);
    expect(result.state.stepData).toEqual({ '1': { businessName: 'Acme Plumbing' } });

    // Tenant rename actually applied.
    const renamed = await getTenantById(tenant.id);
    expect(renamed?.name).toBe('Acme Plumbing');

    // Chat carries the agent's summary + the completion view.
    expect(result.agentTurn.content).toMatch(/Acme Plumbing/);
    const view = (result.agentTurn.payload as { view?: Record<string, unknown> }).view;
    expect(view?.kind).toBe('onboarding_step_complete');
    expect(view?.step).toBe(1);
    expect(view?.nextStep).toBe(2);
  });

  it('refuses an empty business name without advancing state', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    const transport = new ScriptedTransport([
      toolUseResponse('set_business_name', {
        name: '   ',
        summary: 'Saved.',
      }),
    ]);
    const result = await runOnboarderTurn({
      transport,
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: '   ',
    });

    expect(result.agentTurn.content).toMatch(/business name/i);
    const state = await getOnboardingState(tenant.id);
    expect(state?.currentStep).toBe(1);
    expect(state?.completedSteps).toEqual([]);
  });
});

describe('runOnboarderTurn — step 2 (record_services)', () => {
  it('records services + raw text, advances to step 3', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    // Pre-advance to step 2 by calling step 1 first.
    const t1 = new ScriptedTransport([
      toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
    ]);
    await runOnboarderTurn({
      transport: t1,
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });

    const transport = new ScriptedTransport([
      toolUseResponse('record_services', {
        rawText:
          'we do residential plumbing, drain cleaning and water heater installs, occasional emergency calls',
        services: [
          { name: 'residential_plumbing', description: 'General residential plumbing work.' },
          { name: 'drain_cleaning', description: 'Drain unclogging.' },
          { name: 'water_heater_install', description: 'Water heater installation.' },
          { name: 'emergency_calls', description: 'Occasional emergency dispatch.' },
        ],
        summary:
          "So I'm hearing residential plumbing, drains, water heaters, and emergencies. Match?",
      }),
    ]);
    const result = await runOnboarderTurn({
      transport,
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage:
        'we do residential plumbing, drain cleaning and water heater installs, occasional emergency calls',
    });

    expect(result.state.currentStep).toBe(3);
    expect(result.state.completedSteps).toEqual([1, 2]);
    const step2 = result.state.stepData['2'] as { rawText: string; services: unknown[] };
    expect(step2.rawText).toMatch(/residential plumbing/);
    expect(step2.services).toHaveLength(4);

    expect(result.agentTurn.content).toMatch(/match/i);
    const view = (result.agentTurn.payload as { view?: Record<string, unknown> }).view;
    expect(view?.step).toBe(2);
    expect(view?.nextStep).toBe(3);
  });

  it('captures the detected vertical alongside services', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme HVAC', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme HVAC',
    });
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'AC tune-ups, furnace installs, refrigerant work',
          services: [
            { name: 'ac_tuneup', description: 'AC tune-up.' },
            { name: 'furnace_install', description: 'Furnace installation.' },
          ],
          vertical: 'hvac',
          summary: 'HVAC — AC, furnace, refrigerant work. Match?',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'AC tune-ups, furnace installs',
    });
    const step2 = result.state.stepData['2'] as { vertical: string; services: unknown[] };
    expect(step2.vertical).toBe('hvac');
    expect(step2.services).toHaveLength(2);
  });

  it('normalizes a messy vertical label into snake_case', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'dog grooming and pet boarding',
          services: [{ name: 'grooming', description: 'Dog grooming.' }],
          vertical: 'Pet Grooming & Boarding',
          summary: 'OK.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'grooming',
    });
    const step2 = result.state.stepData['2'] as { vertical: string };
    expect(step2.vertical).toBe('pet_grooming_boarding');
  });

  it('falls back to general_services when vertical is missing', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'we do a bit of everything',
          services: [{ name: 'misc', description: 'Various.' }],
          // vertical omitted entirely
          summary: 'OK.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'a bit of everything',
    });
    const step2 = result.state.stepData['2'] as { vertical: string };
    expect(step2.vertical).toBe('general_services');
  });

  it('idempotent re-record overwrites step_data without advancing again', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    // Step 1
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    // Step 2 first attempt.
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'plumbing only',
          services: [{ name: 'plumbing', description: 'Plumbing.' }],
          summary: 'Saved plumbing.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'plumbing only',
    });
    // Step 2 corrected.
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'plumbing and drain cleaning',
          services: [
            { name: 'plumbing', description: 'Plumbing.' },
            { name: 'drain', description: 'Drain cleaning.' },
          ],
          summary: 'Updated.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'plumbing and drain cleaning',
    });

    expect(result.state.completedSteps).toEqual([1, 2]);
    expect(result.state.currentStep).toBe(3);
    const step2 = result.state.stepData['2'] as { services: unknown[] };
    expect(step2.services).toHaveLength(2);
  });

  it('refuses empty services list without advancing', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: '',
          services: [],
          summary: 'Saved.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: '',
    });
    expect(result.agentTurn.content).toMatch(/service/i);
    expect(result.state.currentStep).toBe(2); // didn't advance
  });
});

describe('runOnboarderTurn — step 3 (record_web_presence)', () => {
  async function advanceToStep3(label: string) {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: `${label}@example.com`,
      displayName: 'Op',
      status: 'active',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'plumbing',
          services: [{ name: 'plumbing', description: 'Plumbing.' }],
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'plumbing',
    });
    return { tenant, op };
  }

  it('records web presence with all fields and advances to step 4', async () => {
    const { tenant, op } = await advanceToStep3('webfull');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: 'https://acme.example.com',
          currentPhone: '+15035550199',
          businessHours: 'M-F 8-5, Saturday by appointment',
          summary: "I'll read your site in the background.",
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'https://acme.example.com, 503-555-0199, M-F 8-5',
      pricingBootstrapScraper: 'disabled',
    });

    expect(result.state.currentStep).toBe(4);
    expect(result.state.completedSteps).toEqual([1, 2, 3]);
    const step3 = result.state.stepData['3'] as {
      websiteUrl: string;
      currentPhone: string;
      businessHours: string;
    };
    expect(step3.websiteUrl).toBe('https://acme.example.com/');
    expect(step3.currentPhone).toBe('+15035550199');
    expect(step3.businessHours).toMatch(/M-F 8-5/);
  });

  it('accepts a bare domain by normalizing to https://', async () => {
    const { tenant, op } = await advanceToStep3('webbare');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: 'acme.example.com',
          currentPhone: null,
          businessHours: '24/7 emergency',
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'acme.example.com',
      pricingBootstrapScraper: 'disabled',
    });
    const step3 = result.state.stepData['3'] as { websiteUrl?: string };
    expect(step3.websiteUrl).toBe('https://acme.example.com/');
  });

  it('drops a malformed URL and still records the rest', async () => {
    const { tenant, op } = await advanceToStep3('webbad');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: 'not a url',
          currentPhone: null,
          businessHours: 'whenever',
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'not a url',
    });
    const step3 = result.state.stepData['3'] as Record<string, unknown>;
    expect(step3.websiteUrl).toBeUndefined();
    expect(step3.businessHours).toBe('whenever');
    expect(result.state.currentStep).toBe(4);
  });

  it('advances even without a website (operator may not have one)', async () => {
    const { tenant, op } = await advanceToStep3('webnone');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: null,
          currentPhone: '+15035550199',
          businessHours: 'M-Sa 7am-7pm',
          summary: 'No website is fine.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'no website',
    });
    expect(result.state.currentStep).toBe(4);
    const step3 = result.state.stepData['3'] as Record<string, unknown>;
    expect(step3.websiteUrl).toBeUndefined();
    expect(step3.currentPhone).toBe('+15035550199');
  });

  it('refuses if business hours are missing', async () => {
    const { tenant, op } = await advanceToStep3('webhours');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: 'https://acme.example.com',
          currentPhone: null,
          businessHours: '',
          summary: 'Saved.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: '',
    });
    expect(result.agentTurn.content).toMatch(/business hours/i);
    expect(result.state.currentStep).toBe(3); // didn't advance
  });
});

describe('runOnboarderTurn — step 3 pricing-bootstrap auto-trigger', () => {
  it('fires runPricingBootstrap fire-and-forget when a website URL is set', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    // Pre-advance through 1-2.
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'plumbing',
          services: [{ name: 'plumbing', description: 'Plumbing.' }],
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'plumbing',
    });

    // Stub scraper records that it was called; the transport returns a
    // tool-use that runPricingBootstrap can persist as a real
    // propose_pricing_model action.
    let scraperCalledWith: string | null = null;
    const stubScraper: Scraper = async ({ startUrl }) => {
      scraperCalledWith = startUrl;
      return {
        pages: [
          {
            url: startUrl,
            title: 'Acme Plumbing',
            text: 'We charge $200 for a basic drain unclog.',
            fetchedAt: new Date('2026-04-30T00:00:00Z'),
            httpStatus: 200,
          },
        ],
        errors: [],
      };
    };

    // Two scripted responses: one for the record_web_presence tool call,
    // one for runPricingBootstrap's LLM extraction.
    const transport = new ScriptedTransport([
      toolUseResponse('record_web_presence', {
        websiteUrl: 'https://acme.example.com',
        currentPhone: null,
        businessHours: 'M-F 8-5',
        summary: "I'll read your site in the background.",
      }),
      toolUseResponse('propose_pricing_model', {
        currency: 'USD',
        entries: [
          {
            service_name: 'Drain unclog',
            unit: 'flat',
            price_low_cents: 20000,
            price_high_cents: 20000,
            confidence: 0.8,
            evidence: 'site says $200 for basic drain unclog',
          },
        ],
        confidence: 0.8,
        notes: 'pulled from website during onboarding',
      }),
    ]);

    await runOnboarderTurn({
      transport,
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'https://acme.example.com',
      pricingBootstrapScraper: stubScraper,
    });

    // The fire-and-forget needs a tick to drain. Wait a short loop until
    // the scraper has been called or we hit a timeout.
    for (let i = 0; i < 50 && scraperCalledWith === null; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(scraperCalledWith).toBe('https://acme.example.com/');
  });

  it('does not fire when websiteUrl is null', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'plumbing',
          services: [{ name: 'plumbing', description: 'Plumbing.' }],
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'plumbing',
    });

    let scraperCalled = false;
    const stubScraper: Scraper = async () => {
      scraperCalled = true;
      return { pages: [], errors: [] };
    };
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: null,
          currentPhone: null,
          businessHours: 'M-F 8-5',
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'no website',
      pricingBootstrapScraper: stubScraper,
    });
    // Give any async fire-and-forget a chance to (incorrectly) run.
    await new Promise((r) => setTimeout(r, 100));
    expect(scraperCalled).toBe(false);
  });
});

describe('runOnboarderTurn — step 5 (provision_phone_number)', () => {
  async function advanceToStep5(label: string) {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: `${label}@example.com`,
      displayName: 'Op',
      status: 'active',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'plumbing',
          services: [{ name: 'plumbing', description: 'Plumbing.' }],
          vertical: 'plumbing',
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'plumbing',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: null,
          currentPhone: null,
          businessHours: 'M-F 8-5',
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'no website',
    });
    return { tenant, op };
  }

  it('concierge mode (no provisioner): records the area code as pending and advances', async () => {
    const { tenant, op } = await advanceToStep5('concierge');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('provision_phone_number', {
          areaCode: '503',
          summary: "I'll pass +1-503 to the founder; you'll see your number in the queue.",
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'I want a 503 number',
    });
    expect(result.state.currentStep).toBe(6);
    expect(result.state.completedSteps).toEqual([1, 2, 3, 5]);
    const step5 = result.state.stepData['5'] as Record<string, unknown>;
    expect(step5.pending).toBe(true);
    expect(step5.areaCode).toBe('503');
    expect(step5.phoneNumber).toBeUndefined();
  });

  it('real provisioner: calls it, records the phone number, advances', async () => {
    const { tenant, op } = await advanceToStep5('realprov');
    let provisionerCalledWith: { tenantId: string; areaCode: string | null } | null = null;
    const provisioner = async (provArgs: { tenantId: string; areaCode: string | null }) => {
      provisionerCalledWith = provArgs;
      return { phoneNumber: '+14155550123', alreadyProvisioned: false };
    };
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('provision_phone_number', {
          areaCode: '415',
          summary: 'Done — +1 (415) 555-0123 is yours.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'I want a 415 number',
      phoneProvisioner: provisioner,
    });
    expect(provisionerCalledWith).toEqual({ tenantId: tenant.id, areaCode: '415' });
    expect(result.state.currentStep).toBe(6);
    const step5 = result.state.stepData['5'] as Record<string, unknown>;
    expect(step5.pending).toBe(false);
    expect(step5.phoneNumber).toBe('+14155550123');
  });

  it('rejects a malformed area code by treating it as null', async () => {
    const { tenant, op } = await advanceToStep5('badac');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('provision_phone_number', {
          areaCode: 'wat',
          summary: 'Saved (no area-code preference).',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'somewhere',
    });
    const step5 = result.state.stepData['5'] as Record<string, unknown>;
    expect(step5.areaCode).toBeUndefined();
  });

  it('surfaces the failure to the operator when the provisioner throws', async () => {
    const { tenant, op } = await advanceToStep5('fail');
    const provisioner = async () => {
      throw new Error('Telnyx returned 503');
    };
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('provision_phone_number', {
          areaCode: '415',
          summary: 'Done.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: '415 please',
      phoneProvisioner: provisioner,
    });
    expect(result.agentTurn.content).toMatch(/Telnyx returned 503/);
    // Step 5 didn't complete — currentStep stays where step 3 left it (4),
    // and 5 is not in completedSteps. Operator can retry.
    expect(result.state.currentStep).toBe(4);
    expect(result.state.completedSteps).not.toContain(5);
  });

  it('completeOnboarding does not clobber a real phone number recorded by step 5', async () => {
    const { tenant, op } = await advanceToStep5('preserve');
    const provisioner = async () => ({
      phoneNumber: '+15035550199',
      alreadyProvisioned: false,
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('provision_phone_number', {
          areaCode: '503',
          summary: 'Done.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'do it',
      phoneProvisioner: provisioner,
    });
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('complete_onboarding', { summary: "We're live." }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'go',
    });
    const step5 = result.state.stepData['5'] as Record<string, unknown>;
    // Step 5 step_data is preserved — completeOnboarding skipped over it.
    expect(step5.phoneNumber).toBe('+15035550199');
    expect(step5.skipped).toBeUndefined();
  });
});

describe('runOnboarderTurn — step 8 (complete_onboarding)', () => {
  async function advanceToStep4(label: string) {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: `${label}@example.com`,
      displayName: 'Op',
      status: 'active',
    });
    // Steps 1-3 done.
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('set_business_name', { name: 'Acme', summary: 'OK' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'Acme',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_services', {
          rawText: 'plumbing',
          services: [{ name: 'plumbing', description: 'Plumbing.' }],
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'plumbing',
    });
    await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('record_web_presence', {
          websiteUrl: null,
          currentPhone: null,
          businessHours: 'M-F 8-5',
          summary: 'OK',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'no website',
    });
    return { tenant, op };
  }

  it('skips steps 4-7 and stamps completedAt on step 8', async () => {
    const { tenant, op } = await advanceToStep4('graduate');
    const result = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('complete_onboarding', {
          summary: "OK, you're live. Phase 1 is on.",
          rehearsalNotes: 'Operator prefers terse, no apologies.',
        }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: "I'm ready",
    });

    expect(result.state.completedAt).not.toBeNull();
    expect(result.state.completedSteps).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.state.currentStep).toBe(8);
    // Skipped steps recorded with the marker; step 8 has phase1Active.
    const data = result.state.stepData;
    expect((data['4'] as Record<string, unknown>).skipped).toBe(true);
    expect((data['5'] as Record<string, unknown>).skipped).toBe(true);
    expect((data['6'] as Record<string, unknown>).skipped).toBe(true);
    expect((data['7'] as Record<string, unknown>).skipped).toBe(true);
    expect((data['8'] as Record<string, unknown>).phase1Active).toBe(true);
    expect((data['8'] as Record<string, unknown>).rehearsalNotes).toBe(
      'Operator prefers terse, no apologies.',
    );

    expect(result.agentTurn.content).toMatch(/Phase 1/);
    const view = (result.agentTurn.payload as { view?: Record<string, unknown> }).view;
    expect(view?.step).toBe(8);
    expect(((view as Record<string, unknown>).detail as Record<string, unknown>).completed).toBe(
      true,
    );
  });

  it('is idempotent: re-running complete_onboarding does not double-stamp completedAt', async () => {
    const { tenant, op } = await advanceToStep4('idempot');
    const first = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('complete_onboarding', { summary: 'Done.' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'ok',
    });
    const firstCompletedAt = first.state.completedAt;
    expect(firstCompletedAt).not.toBeNull();

    const second = await runOnboarderTurn({
      transport: new ScriptedTransport([
        toolUseResponse('complete_onboarding', { summary: 'Done again.' }),
      ]),
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'ok',
    });
    expect(second.state.completedAt?.getTime()).toBe(firstCompletedAt?.getTime());
  });
});

describe('runOnboarderTurn — non-tool-using turn', () => {
  it('passes through plain text replies without state changes', async () => {
    const tenant = await createTestTenant();
    const op = await createOperator(tenant.id, {
      email: 'op@example.com',
      displayName: 'Op',
      status: 'active',
    });
    const transport = new ScriptedTransport([textResponse("Hi! What's your business called?")]);
    const result = await runOnboarderTurn({
      transport,
      tenantId: tenant.id,
      operatorId: op.id,
      operatorMessage: 'hi',
    });
    expect(result.agentTurn.content).toMatch(/business called/);
    expect(result.state.currentStep).toBe(1);
    expect(result.state.completedSteps).toEqual([]);
  });
});
