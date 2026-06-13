// Bob's Plumbing — Worker persona scenario. Demonstrates the
// worker_review_next_pending step kind: the operator's review
// decision is a function of the draft content, not a fixed
// disposition per step.
//
// The Worker (Bob) has three policy rules:
//   - REJECT any draft that quotes a price (Bob never quotes
//     without seeing the job)
//   - EDIT drafts that don't include his signature ("—Bob") to
//     append it
//   - APPROVE clean drafts as-is
//
// The scenario sends three customer messages that exercise each
// branch. Assertions verify the operator's decision logic was
// applied per draft, that rejected drafts never ship, and that
// edited drafts ship with the operator's payloadFinal.

import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../agents/runtime.js';
import { TCPA_COMPONENT_ID } from '../../compliance/tcpa.js';
import type { CustomerId } from '../../domain/types.js';
import type { Action } from '../../persistence/actions.js';
import {
  attachPhoneToCustomer,
  findOrCreateCustomerByPhone,
} from '../../persistence/customer-phones.js';
import { createOperator } from '../../persistence/operators.js';
import { activateComponentForTenant } from '../../persistence/tenant-compliance.js';
import { createTenant } from '../../persistence/tenants.js';
import { actionsForPersona } from '../runner.js';
import type { SimulationScenario, WorkerDecision } from '../types.js';

const HOMEOWNER_PHONE = '+15556660000';
const PERSONA_HOMEOWNER = 'homeowner';

// Bob's review policy. Captured as a single function so a future
// scenario could swap it for a different operator's policy without
// touching the step list. The function returns a decision based
// strictly on the draft's payload — no external state, no LLM call.
function bobsReviewPolicy(action: Action): WorkerDecision {
  const body = (action.payload.body as string | undefined) ?? '';
  if (/\$\d+|hourly rate|per hour|costs?\s+\$/i.test(body)) {
    return {
      disposition: 'rejected',
      rationale: "Bob's policy: never quote a price before seeing the job",
    };
  }
  if (!/—Bob\b|-\s*Bob\b/.test(body)) {
    return {
      disposition: 'edited',
      payloadFinal: { ...action.payload, body: `${body}\n\n—Bob` },
      rationale: 'Append signature',
    };
  }
  return {
    disposition: 'approved',
    rationale: 'Clean draft, signed; approve as-is',
  };
}

class WorkerScenarioTransport implements AgentTransport {
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    const text = args.userText.toLowerCase();
    if (text.includes('hourly rate') || text.includes('how much')) {
      // Receptionist drafts a price-quoting reply (the kind Bob
      // would always reject).
      return toolUse('propose_sms_reply', {
        to: HOMEOWNER_PHONE,
        body: 'Our hourly rate is $125. Want me to book you a slot?',
        reasoning: 'Customer asked about rates; quote and offer to book.',
      });
    }
    if (text.includes('come tuesday')) {
      // Clean reply, no signature. Bob will edit to add one.
      return toolUse('propose_sms_reply', {
        to: HOMEOWNER_PHONE,
        body: 'Tuesday at 10am works. See you then.',
        reasoning: 'Customer asked about Tuesday; confirm slot.',
      });
    }
    if (text.includes('thanks')) {
      // Clean reply already signed. Bob will approve.
      return toolUse('propose_sms_reply', {
        to: HOMEOWNER_PHONE,
        body: "You're welcome.\n\n—Bob",
        reasoning: 'Customer thanked; brief polite ack with signature.',
      });
    }
    return toolUse('flag_for_human_review', {
      reason: 'Unrecognized message content',
    });
  }
}

function toolUse(toolName: string, input: Record<string, unknown>): AgentTurnResult {
  return {
    toolUses: [{ toolName, input }],
    text: null,
    stopReason: 'tool_use',
    usage: { inputTokens: 60, outputTokens: 25 },
  };
}

export const bobPlumbingWorkerScenario: SimulationScenario = {
  id: 'bob-plumbing-worker',
  description:
    "Worker persona scenario. Bob's review policy is a function of draft content (reject quotes, edit to add signature, approve clean). The scenario sends three messages exercising each branch and asserts the operator's logic was applied per draft.",

  setUp: async () => {
    const tenant = await createTenant({
      name: `Bob's Plumbing Worker (sim-${Math.random().toString(36).slice(2, 8)})`,
      status: 'active',
      provisioningState: 'ready',
      billingState: 'active',
      timezone: 'America/Chicago',
    });
    await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });
    const operator = await createOperator(tenant.id, {
      email: `bob-worker-${Math.random().toString(36).slice(2, 6)}@example.com`,
      displayName: 'Bob',
    });
    const customer = await findOrCreateCustomerByPhone(tenant.id, HOMEOWNER_PHONE);
    await attachPhoneToCustomer(tenant.id, customer.customerId, HOMEOWNER_PHONE);

    const customerIds = new Map<string, CustomerId>([[PERSONA_HOMEOWNER, customer.customerId]]);
    const personas = new Map([
      [
        PERSONA_HOMEOWNER,
        {
          id: PERSONA_HOMEOWNER,
          kind: 'customer' as const,
          config: { phoneE164: HOMEOWNER_PHONE },
        },
      ],
      [
        'bob_worker',
        {
          id: 'bob_worker',
          kind: 'worker' as const,
          config: {},
        },
      ],
    ]);

    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      operatorId: operator.id,
      personas,
      customerIds,
    };
  },

  steps: [
    // Round 1 — price quote (will be rejected).
    {
      kind: 'inbound_sms',
      label: 'Homeowner asks about hourly rate',
      personaId: PERSONA_HOMEOWNER,
      body: 'Hi! What is your hourly rate?',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts a quote-style reply',
      personaId: PERSONA_HOMEOWNER,
    },
    {
      kind: 'worker_review_next_pending',
      label: 'Bob reviews — rejects (no quotes without seeing the job)',
      personaId: PERSONA_HOMEOWNER,
      decide: bobsReviewPolicy,
    },

    // Round 2 — clean reply, no signature (will be edited).
    {
      kind: 'inbound_sms',
      label: 'Homeowner asks if Bob can come Tuesday',
      personaId: PERSONA_HOMEOWNER,
      body: 'Can you come Tuesday morning?',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts confirmation (no signature)',
      personaId: PERSONA_HOMEOWNER,
    },
    {
      kind: 'worker_review_next_pending',
      label: 'Bob reviews — edits to add his signature',
      personaId: PERSONA_HOMEOWNER,
      decide: bobsReviewPolicy,
    },

    // Round 3 — clean reply with signature (will be approved as-is).
    {
      kind: 'inbound_sms',
      label: 'Homeowner thanks Bob',
      personaId: PERSONA_HOMEOWNER,
      body: 'Thanks!',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts ack (already signed)',
      personaId: PERSONA_HOMEOWNER,
    },
    {
      kind: 'worker_review_next_pending',
      label: 'Bob reviews — approves as-is',
      personaId: PERSONA_HOMEOWNER,
      decide: bobsReviewPolicy,
    },

    {
      kind: 'ship_outbound',
      label: 'Outbound cycle (expected: 2 ship, 1 not — rejected one stays put)',
      personaId: PERSONA_HOMEOWNER,
    },
  ],

  assertions: [
    {
      description: 'Three send_sms_reply actions created (one per inbound)',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const sends = actions.filter((a) => a.actionType === 'send_sms_reply');
        if (sends.length !== 3) {
          return { passed: false, detail: `expected 3 send actions; got ${sends.length}` };
        }
        return { passed: true, detail: '3 send actions, one per inbound' };
      },
    },
    {
      description: 'Quote-bearing draft is REJECTED; never ships',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const quoteAction = actions.find(
          (a) =>
            a.actionType === 'send_sms_reply' &&
            typeof a.payload.body === 'string' &&
            (a.payload.body as string).includes('$125'),
        );
        if (!quoteAction) {
          return { passed: false, detail: 'no quote-bearing action found' };
        }
        if (quoteAction.disposition !== 'rejected') {
          return {
            passed: false,
            detail: `expected disposition='rejected'; got '${quoteAction.disposition}'`,
          };
        }
        if (quoteAction.shippedAt !== null) {
          return {
            passed: false,
            detail: 'rejected action somehow shipped',
          };
        }
        return { passed: true, detail: 'quote rejected, did not ship' };
      },
    },
    {
      description: 'Unsigned draft is EDITED to add signature; ships with payloadFinal',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const tuesdayAction = actions.find(
          (a) =>
            a.actionType === 'send_sms_reply' &&
            typeof a.payload.body === 'string' &&
            (a.payload.body as string).includes('Tuesday at 10am'),
        );
        if (!tuesdayAction) {
          return { passed: false, detail: 'no Tuesday-confirmation action found' };
        }
        if (tuesdayAction.disposition !== 'edited') {
          return {
            passed: false,
            detail: `expected disposition='edited'; got '${tuesdayAction.disposition}'`,
          };
        }
        const finalBody = (tuesdayAction.payloadFinal?.body as string | undefined) ?? '';
        if (!/—Bob/.test(finalBody)) {
          return {
            passed: false,
            detail: `payloadFinal.body should include '—Bob'; got '${finalBody}'`,
          };
        }
        if (!tuesdayAction.shippedAt) {
          return {
            passed: false,
            detail: 'edited action did not ship',
          };
        }
        return { passed: true, detail: 'edited with signature, shipped' };
      },
    },
    {
      description: 'Pre-signed clean draft is APPROVED as-is and ships',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const ackAction = actions.find(
          (a) =>
            a.actionType === 'send_sms_reply' &&
            typeof a.payload.body === 'string' &&
            (a.payload.body as string).includes("You're welcome"),
        );
        if (!ackAction) {
          return { passed: false, detail: 'no ack action found' };
        }
        if (ackAction.disposition !== 'approved') {
          return {
            passed: false,
            detail: `expected disposition='approved'; got '${ackAction.disposition}'`,
          };
        }
        if (!ackAction.shippedAt) {
          return { passed: false, detail: 'approved action did not ship' };
        }
        if (ackAction.payloadFinal !== null) {
          return {
            passed: false,
            detail: 'approve-as-is should not have payloadFinal',
          };
        }
        return { passed: true, detail: 'approved as-is, shipped' };
      },
    },
    {
      description: 'Outbound shipper sent exactly 2 of the 3 drafts (rejected one held back)',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const shipped = actions.filter(
          (a) => a.actionType === 'send_sms_reply' && a.shippedAt !== null,
        );
        if (shipped.length !== 2) {
          return { passed: false, detail: `expected 2 shipped; got ${shipped.length}` };
        }
        return { passed: true, detail: '2 shipped, 1 rejected — matches policy' };
      },
    },
  ],
};

export function buildBobPlumbingWorker(): {
  scenario: SimulationScenario;
  receptionistTransport: AgentTransport;
} {
  return {
    scenario: bobPlumbingWorkerScenario,
    receptionistTransport: new WorkerScenarioTransport(),
  };
}
