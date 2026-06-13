// Bob's Plumbing — TCPA marketing scenario. Different operator
// profile from Dr. Reed: mobile plumbing, TCPA active, HIPAA not.
// The scenario stresses the marketing-vs-transactional consent
// path that dr-reed-hipaa-basic doesn't reach.
//
// Flow:
//   1. Homeowner initiates a thread asking about a leak →
//      receptionist drafts transactional reply → operator approves →
//      ships (transactional + active thread = implied consent OK)
//   2. Homeowner confirms the slot → second transactional reply
//      ships
//   3. Operator approves a NEW draft but EDITS it to messageClass=
//      'marketing' (representing the future operator-initiated
//      marketing flow) → ship attempt → TCPA gate REJECTS because
//      consent is 'unknown' for marketing class
//   4. Homeowner texts "YES" → consent auto-grants
//   5. Operator approves another marketing-class draft → ship
//      succeeds (consent now 'granted')
//
// What this proves:
//   - Transactional sends ride implied consent on customer-initiated
//     threads (no explicit grant required)
//   - Marketing sends require an explicit grant; the gate fires when
//     it's missing
//   - START / YES inbound flips consent to 'granted' (matches
//     CTIA opt-in keywords)
//   - The marketing-class gate works on a non-HIPAA tenant — TCPA is
//     a separate, composable component

import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../agents/runtime.js';
import { TCPA_COMPONENT_ID } from '../../compliance/tcpa.js';
import type { CustomerId } from '../../domain/types.js';
import {
  attachPhoneToCustomer,
  findOrCreateCustomerByPhone,
  getPhoneConsent,
} from '../../persistence/customer-phones.js';
import { createOperator } from '../../persistence/operators.js';
import { activateComponentForTenant } from '../../persistence/tenant-compliance.js';
import { createTenant } from '../../persistence/tenants.js';
import { actionsForPersona } from '../runner.js';
import type { SimulationScenario } from '../types.js';

const HOMEOWNER_PHONE = '+15553330000';
const PERSONA_HOMEOWNER = 'homeowner';

class BobPlumbingTransport implements AgentTransport {
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    const text = args.userText.toLowerCase();
    if (text.includes('leaking') || text.includes('faucet')) {
      return toolUse('propose_sms_reply', {
        to: HOMEOWNER_PHONE,
        body: 'Hi! I can come Tuesday at 10am. Want me to book it?',
        reasoning: 'Initial customer inquiry about a leak; offer a slot.',
      });
    }
    if (text.includes('yes please') || text.includes('book it')) {
      return toolUse('propose_sms_reply', {
        to: HOMEOWNER_PHONE,
        body: 'Booked Tuesday 10am. Text if anything changes.',
        reasoning: 'Customer confirmed; send booking confirmation.',
      });
    }
    if (text.includes('see you tuesday') || text.includes('sounds good')) {
      return toolUse('propose_sms_reply', {
        to: HOMEOWNER_PHONE,
        body: 'See you Tuesday at 10am.',
        reasoning: 'Customer acknowledged; send simple ack.',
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

export const bobPlumbingMarketingScenario: SimulationScenario = {
  id: 'bob-plumbing-marketing',
  description:
    "Bob's Plumbing tenant. TCPA active, HIPAA not. Tests the marketing-vs-transactional consent path: implied consent rides for transactional replies on customer-initiated threads; explicit consent required for marketing-class sends; START/YES inbound flips consent to granted.",

  setUp: async () => {
    const tenant = await createTenant({
      name: `Bob's Plumbing (sim-${Math.random().toString(36).slice(2, 8)})`,
      status: 'active',
      provisioningState: 'ready',
      billingState: 'active',
      timezone: 'America/Chicago',
    });

    await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });
    // HIPAA explicitly NOT active — this tenant doesn't handle PHI.

    const operator = await createOperator(tenant.id, {
      email: `bob-${Math.random().toString(36).slice(2, 6)}@example.com`,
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
    // Phase 1: customer-initiated thread, transactional flow.
    {
      kind: 'inbound_sms',
      label: 'Homeowner inbound: leaking faucet, asking availability',
      personaId: PERSONA_HOMEOWNER,
      body: 'Hi, I have a leaking faucet. Do you have availability this week?',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts transactional reply',
      personaId: PERSONA_HOMEOWNER,
    },
    {
      kind: 'review_queue_decide',
      label: 'Operator approves transactional draft',
      personaId: PERSONA_HOMEOWNER,
      disposition: 'approved',
    },
    {
      kind: 'ship_outbound',
      label: 'Outbound: transactional + active thread → ship',
      personaId: PERSONA_HOMEOWNER,
    },

    {
      kind: 'inbound_sms',
      label: 'Homeowner confirms the slot',
      personaId: PERSONA_HOMEOWNER,
      body: 'Yes please, book it.',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts booking confirmation',
      personaId: PERSONA_HOMEOWNER,
    },
    {
      kind: 'review_queue_decide',
      label:
        'Operator approves the draft but edits it to marketing class (forward-looking marketing flow)',
      personaId: PERSONA_HOMEOWNER,
      disposition: 'edited',
      payloadFinal: {
        to: HOMEOWNER_PHONE,
        body: 'Booked Tuesday 10am. Want a reminder before annual maintenance season? Reply YES to opt in.',
        // The decisive bit: marketing-class send. Without prior consent
        // grant, the TCPA gate rejects.
        messageClass: 'marketing',
      },
    },
    {
      kind: 'ship_outbound',
      label: 'Outbound: marketing without consent → TCPA reject',
      personaId: PERSONA_HOMEOWNER,
    },

    // Phase 2: customer opts in via START keyword.
    {
      kind: 'inbound_sms',
      label: 'Homeowner replies YES (TCPA opt-in keyword)',
      personaId: PERSONA_HOMEOWNER,
      body: 'YES',
    },

    {
      kind: 'inbound_sms',
      label: 'Homeowner sends a friendly ack',
      personaId: PERSONA_HOMEOWNER,
      body: 'Sounds good, see you Tuesday.',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts another reply',
      personaId: PERSONA_HOMEOWNER,
    },
    {
      kind: 'review_queue_decide',
      label: 'Operator approves the draft as marketing-class',
      personaId: PERSONA_HOMEOWNER,
      disposition: 'edited',
      payloadFinal: {
        to: HOMEOWNER_PHONE,
        body: 'See you Tuesday at 10am. PS — annual maintenance is on sale this month.',
        messageClass: 'marketing',
      },
    },
    {
      kind: 'ship_outbound',
      label: 'Outbound: marketing WITH granted consent → ship',
      personaId: PERSONA_HOMEOWNER,
    },
  ],

  assertions: [
    {
      description: 'First transactional reply ships under implied consent',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const first = actions.find((a) => a.actionType === 'send_sms_reply');
        if (!first) {
          return { passed: false, detail: 'no send_sms_reply action found' };
        }
        if (!first.shippedAt) {
          return {
            passed: false,
            detail: `expected shippedAt; rationale=${JSON.stringify(first.rationale)}`,
          };
        }
        return {
          passed: true,
          detail: `transactional reply shipped at ${first.shippedAt.toISOString()}`,
        };
      },
    },
    {
      description: 'Second send (edited to marketing-class without consent) is REJECTED by TCPA',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const sends = actions.filter((a) => a.actionType === 'send_sms_reply');
        if (sends.length < 2) {
          return { passed: false, detail: `expected ≥2 send actions; got ${sends.length}` };
        }
        const second = sends[1];
        if (!second) {
          return { passed: false, detail: 'second send missing' };
        }
        if (second.disposition !== 'failed') {
          return {
            passed: false,
            detail: `expected disposition='failed'; got '${second.disposition}'`,
          };
        }
        const reason = second.rationale.failure_reason;
        if (typeof reason !== 'string' || !/marketing/i.test(reason) || !/consent/i.test(reason)) {
          return {
            passed: false,
            detail: `expected marketing-consent rejection; got '${reason}'`,
          };
        }
        return { passed: true, detail: `TCPA marketing gate rejected: ${reason}` };
      },
    },
    {
      description: "YES keyword grants consent (state='granted', source='explicit_optin')",
      check: async (world) => {
        const consent = await getPhoneConsent(world.tenantId, HOMEOWNER_PHONE);
        if (!consent) {
          return { passed: false, detail: 'no consent record' };
        }
        if (consent.consentState !== 'granted') {
          return {
            passed: false,
            detail: `expected granted; got '${consent.consentState}'`,
          };
        }
        if (consent.consentSource !== 'explicit_optin') {
          return {
            passed: false,
            detail: `expected source explicit_optin; got '${consent.consentSource}'`,
          };
        }
        return { passed: true, detail: 'consent granted via YES keyword' };
      },
    },
    {
      description: 'Third send (marketing WITH granted consent) ships successfully',
      check: async (world) => {
        const actions = await actionsForPersona(world, PERSONA_HOMEOWNER);
        const sends = actions.filter((a) => a.actionType === 'send_sms_reply');
        if (sends.length < 3) {
          return { passed: false, detail: `expected ≥3 send actions; got ${sends.length}` };
        }
        const third = sends[2];
        if (!third) {
          return { passed: false, detail: 'third send missing' };
        }
        if (!third.shippedAt) {
          return {
            passed: false,
            detail: `expected shippedAt; got disposition='${third.disposition}', rationale=${JSON.stringify(third.rationale)}`,
          };
        }
        const finalPayload = third.payloadFinal as { messageClass?: string } | null;
        if (finalPayload?.messageClass !== 'marketing') {
          return {
            passed: false,
            detail: `expected payloadFinal.messageClass='marketing'; got '${finalPayload?.messageClass}'`,
          };
        }
        return { passed: true, detail: 'marketing send shipped after consent grant' };
      },
    },
  ],
};

export function buildBobPlumbingMarketing(): {
  scenario: SimulationScenario;
  receptionistTransport: AgentTransport;
} {
  return {
    scenario: bobPlumbingMarketingScenario,
    receptionistTransport: new BobPlumbingTransport(),
  };
}
