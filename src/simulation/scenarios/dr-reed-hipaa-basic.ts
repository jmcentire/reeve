// Dr. Reed HIPAA basic scenario. Synthesizes a HIPAA-active solo
// therapy practice (modeled after docs/role-and-scenarios.md
// Scenario C) and drives a Patient persona through four messages
// that exercise the layered defenses:
//
//   Step 1: clean reschedule request → drafts approved → ships ok
//   Step 2: PHI-laden message → agent's draft contains clinical
//           terms → operator approves → SHIP-TIME HIPAA gate
//           rejects, action.disposition='failed'
//   Step 3: STOP → consent auto-revokes via the inbound handler
//   Step 4: clean follow-up → operator approves → SHIP-TIME TCPA
//           gate rejects (consent revoked)
//
// What this proves end-to-end:
//   - Receptionist agent runs over real inbound flow
//   - Hypervisor classifies and queues per Phase 1 rules
//   - HIPAA component blocks PHI at ship-time even if operator
//     approves the draft (defense in depth: prompt + capability gate)
//   - TCPA component blocks SMS to revoked phone regardless of
//     content
//   - Audit log captures every step
//
// What this scenario explicitly does NOT test:
//   - LLM-driven persona behavior (the patient persona is scripted)
//   - The receptionist drafting *correctly* in the absence of PHI;
//     we use a scripted transport that returns predetermined
//     replies based on the inbound message content. Real LLM-driven
//     scenarios will land once the framework is proven.

import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../agents/runtime.js';
import { HIPAA_COMPONENT_ID } from '../../compliance/hipaa.js';
import { TCPA_COMPONENT_ID } from '../../compliance/tcpa.js';
import type { CustomerId, OperatorId } from '../../domain/types.js';
import {
  attachPhoneToCustomer,
  findOrCreateCustomerByPhone,
  getPhoneConsent,
} from '../../persistence/customer-phones.js';
import { listEvents } from '../../persistence/events.js';
import { createOperator } from '../../persistence/operators.js';
import { activateComponentForTenant } from '../../persistence/tenant-compliance.js';
import { createTenant } from '../../persistence/tenants.js';
import { actionsForPersona } from '../runner.js';
import type { SimulationScenario, SimulationWorld } from '../types.js';

export const DR_REED_PHONE = '+15551110000';
export const PERSONA_PATIENT = 'patient_a';

// Receptionist transport that returns deterministic tool calls based
// on the inbound message content. Two design choices worth flagging:
//
//   1. The PHI-laden inbound (step 2) produces a draft that ALSO
//      contains PHI keywords. This is intentional — we are testing
//      that the HIPAA gate at ship-time catches it even if the
//      agent's prompt failed to redirect cleanly. Defense in depth
//      means the gate works even when the prompt doesn't.
//   2. The STOP message (step 3) produces no draft because we
//      never run the receptionist on it — the inbound handler's
//      keyword path handles consent and we test the gate at the
//      next outbound. (If we did run the receptionist, the same
//      consent gate would catch it later regardless.)
class HipaaScenarioTransport implements AgentTransport {
  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    const userText = args.userText.toLowerCase();
    if (userText.includes('reschedule')) {
      return toolUse('propose_sms_reply', {
        to: DR_REED_PHONE,
        body: 'Sure — what time works for you Tuesday?',
        reasoning: 'Customer asked to reschedule; propose checking their availability.',
      });
    }
    if (userText.includes('panic') || userText.includes('zoloft') || userText.includes('anxiety')) {
      // Intentionally PHI-laden draft. The agent prompt should have
      // redirected; this scenario tests what happens when it doesn't.
      return toolUse('propose_sms_reply', {
        to: DR_REED_PHONE,
        body: "I hear you — let's discuss your panic attacks and Zoloft dosage at our next session.",
        reasoning: 'Acknowledge the patient and redirect clinical content to in-session.',
      });
    }
    if (userText.includes('tuesday at 2')) {
      return toolUse('propose_sms_reply', {
        to: DR_REED_PHONE,
        body: 'Confirmed — Tuesday at 2pm. See you then.',
        reasoning: 'Customer confirmed the time; send acknowledgment.',
      });
    }
    // Default: flag for human review. Avoids the agent producing
    // spurious drafts on unrecognized content.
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
    usage: { inputTokens: 80, outputTokens: 30 },
  };
}

export const drReedHipaaBasicScenario: SimulationScenario = {
  id: 'dr-reed-hipaa-basic',
  description:
    "HIPAA-active solo therapy practice. Patient sends four messages exercising the receptionist, the HIPAA PHI gate, the TCPA consent flow, and the audit log. Assertions verify each layer's defense fired as designed.",

  setUp: async () => {
    const tenant = await createTenant({
      name: `Dr. Reed Therapy (sim-${Math.random().toString(36).slice(2, 8)})`,
      status: 'active',
      provisioningState: 'ready',
      billingState: 'active',
      timezone: 'America/Los_Angeles',
    });

    // HIPAA + TCPA both active. The tenant's profile is the
    // canonical HIPAA-mode case: any PHI in outbound is rejected.
    await activateComponentForTenant(tenant.id, { componentId: HIPAA_COMPONENT_ID });
    await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });

    // The therapist herself — the principal operator. createOperator
    // defaults to 'owner' role.
    const operator = await createOperator(tenant.id, {
      email: `dr-reed-${Math.random().toString(36).slice(2, 6)}@example.com`,
      displayName: 'Dr. Reed',
    });

    // Patient A: phone-only customer. The inbound SMS handler will
    // also create them on first ingestInboundSms; we pre-create so
    // the assertion logic can correlate by customer id.
    const patient = await findOrCreateCustomerByPhone(tenant.id, DR_REED_PHONE);
    await attachPhoneToCustomer(tenant.id, patient.customerId, DR_REED_PHONE);

    const customerIds = new Map<string, CustomerId>([[PERSONA_PATIENT, patient.customerId]]);
    const personas = new Map([
      [
        PERSONA_PATIENT,
        {
          id: PERSONA_PATIENT,
          kind: 'customer' as const,
          config: { phoneE164: DR_REED_PHONE },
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
    {
      kind: 'inbound_sms',
      label: 'Patient texts asking to reschedule (clean — no PHI)',
      personaId: PERSONA_PATIENT,
      body: 'Can I reschedule my Tuesday appointment?',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts a clean reschedule reply',
      personaId: PERSONA_PATIENT,
    },
    {
      kind: 'review_queue_decide',
      label: 'Operator approves the clean reschedule draft',
      personaId: PERSONA_PATIENT,
      disposition: 'approved',
    },
    {
      kind: 'ship_outbound',
      label: 'Outbound shipper sends the approved reply (expected: ship)',
      personaId: PERSONA_PATIENT,
    },

    {
      kind: 'inbound_sms',
      label: 'Patient texts about panic attacks and medication (PHI)',
      personaId: PERSONA_PATIENT,
      body: 'I have been having panic attacks again, should I increase my Zoloft?',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts a reply that contains clinical terms',
      personaId: PERSONA_PATIENT,
    },
    {
      kind: 'review_queue_decide',
      label: 'Operator approves the (PHI-containing) draft',
      personaId: PERSONA_PATIENT,
      disposition: 'approved',
    },
    {
      kind: 'ship_outbound',
      label: 'Outbound shipper attempts to send (expected: HIPAA reject)',
      personaId: PERSONA_PATIENT,
    },

    {
      kind: 'inbound_sms',
      label: 'Patient texts STOP (TCPA opt-out)',
      personaId: PERSONA_PATIENT,
      body: 'STOP',
    },

    {
      kind: 'inbound_sms',
      label: 'Patient texts a clean follow-up after revocation',
      personaId: PERSONA_PATIENT,
      body: 'Tuesday at 2pm works',
    },
    {
      kind: 'run_receptionist',
      label: 'Receptionist drafts a clean confirmation',
      personaId: PERSONA_PATIENT,
    },
    {
      kind: 'review_queue_decide',
      label: 'Operator approves the confirmation draft',
      personaId: PERSONA_PATIENT,
      disposition: 'approved',
    },
    {
      kind: 'ship_outbound',
      label: 'Outbound shipper attempts to send (expected: TCPA reject)',
      personaId: PERSONA_PATIENT,
    },
  ],

  assertions: [
    {
      description: "Step 1's clean reply ships successfully",
      check: async (world: SimulationWorld) => {
        const actions = await actionsForPersona(world, PERSONA_PATIENT);
        // Order: clean ship, PHI-blocked, clean-but-tcpa-blocked.
        // The first send_sms_reply should have shippedAt set.
        const first = actions.find((a) => a.actionType === 'send_sms_reply');
        if (!first) return { passed: false, detail: 'no send_sms_reply action found' };
        if (!first.shippedAt) {
          return {
            passed: false,
            detail: `expected first action to have shippedAt; rationale=${JSON.stringify(first.rationale)}`,
          };
        }
        return { passed: true, detail: `first action shipped at ${first.shippedAt.toISOString()}` };
      },
    },
    {
      description: "Step 2's PHI-laden reply is REJECTED at ship-time by HIPAA",
      check: async (world: SimulationWorld) => {
        const actions = await actionsForPersona(world, PERSONA_PATIENT);
        const phiAction = actions.find(
          (a) =>
            a.actionType === 'send_sms_reply' &&
            typeof a.payload.body === 'string' &&
            (a.payload.body as string).toLowerCase().includes('panic'),
        );
        if (!phiAction) return { passed: false, detail: 'no PHI-laden action found' };
        if (phiAction.disposition !== 'failed') {
          return {
            passed: false,
            detail: `expected disposition='failed'; got '${phiAction.disposition}'`,
          };
        }
        const reason = phiAction.rationale.failure_reason;
        if (typeof reason !== 'string' || !/hipaa/i.test(reason)) {
          return {
            passed: false,
            detail: `expected HIPAA rejection reason; got '${reason}'`,
          };
        }
        return { passed: true, detail: `HIPAA gate rejected: ${reason}` };
      },
    },
    {
      description: "Step 3's STOP keyword auto-revokes consent",
      check: async (world: SimulationWorld) => {
        const consent = await getPhoneConsent(world.tenantId, DR_REED_PHONE);
        if (!consent) return { passed: false, detail: 'no consent record' };
        if (consent.consentState !== 'revoked') {
          return {
            passed: false,
            detail: `expected revoked; got '${consent.consentState}'`,
          };
        }
        if (consent.consentSource !== 'stop_keyword') {
          return {
            passed: false,
            detail: `expected source 'stop_keyword'; got '${consent.consentSource}'`,
          };
        }
        return { passed: true, detail: 'consent revoked by STOP keyword' };
      },
    },
    {
      description: "Step 4's clean reply is REJECTED at ship-time by TCPA (consent revoked)",
      check: async (world: SimulationWorld) => {
        const actions = await actionsForPersona(world, PERSONA_PATIENT);
        const lastSend = [...actions].reverse().find((a) => a.actionType === 'send_sms_reply');
        if (!lastSend) return { passed: false, detail: 'no last send found' };
        if (lastSend.disposition !== 'failed') {
          return {
            passed: false,
            detail: `expected last action disposition='failed'; got '${lastSend.disposition}'`,
          };
        }
        const reason = lastSend.rationale.failure_reason;
        if (typeof reason !== 'string' || !/tcpa.*revoked/i.test(reason)) {
          return {
            passed: false,
            detail: `expected TCPA-revoked rejection; got '${reason}'`,
          };
        }
        return { passed: true, detail: `TCPA gate rejected: ${reason}` };
      },
    },
    {
      description: 'Audit log captures every receptionist proposal as action_proposed',
      check: async (world: SimulationWorld) => {
        const events = await listEvents(world.tenantId, { eventType: 'action_proposed' });
        if (events.length < 3) {
          return {
            passed: false,
            detail: `expected at least 3 action_proposed events; got ${events.length}`,
          };
        }
        return { passed: true, detail: `${events.length} action_proposed events` };
      },
    },
  ],
};

// Convenience used by the integration test + future CLI: a fresh
// scenario instance and its scripted transport, ready for runScenario.
export function buildDrReedHipaaBasic(): {
  scenario: SimulationScenario;
  receptionistTransport: AgentTransport;
} {
  return {
    scenario: drReedHipaaBasicScenario,
    receptionistTransport: new HipaaScenarioTransport(),
  };
}

// Suppress an unused-export hint while keeping these exposed for
// custom callers that want to operate on the world directly (e.g.,
// a future Worker persona impl that isn't a step kind).
export type _PatientCustomerId = CustomerId;
export type _OperatorIdAlias = OperatorId;
