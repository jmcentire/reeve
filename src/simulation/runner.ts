// Simulation runner. Executes a scenario step-by-step against
// reeve's real interfaces and produces a transcript + assertion
// results. The runner is the dispatcher between the scenario's
// declarative step list and reeve's production functions
// (ingestInboundSms, runReceptionist, decideAction,
// shipOutboundActions, readProjection).
//
// What the runner does NOT do: invent steps. The scenario is
// fully declarative; the runner is a switch statement. Persona
// "agency" comes from the scenario author writing varied step
// sequences. v0.6+ adds LLM-driven personas where the next step
// is computed from the world state.

import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../adapters/email/tenant-sender-interface.js';
import { MemoryTelephony } from '../adapters/telephony/memory.js';
import { runReceptionist } from '../agents/receptionist.js';
import type { CustomerId, TenantId } from '../domain/types.js';
import { reconcileTenantSecurityState } from '../jobs/credential-health.js';
import { ingestInboundSms } from '../jobs/inbound-sms.js';
import { shipOutboundActions } from '../jobs/outbound-action.js';
import { logger } from '../observability/logger.js';
import { type Action, decideAction, listPendingActions } from '../persistence/actions.js';
import { getConversationTimeline } from '../persistence/conversation-timeline.js';
import {
  createConversation,
  findConversationByExternalThread,
} from '../persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../persistence/customer-emails.js';
import { type Message, insertInboundEmail } from '../persistence/messages.js';
import { readProjection } from '../plugins/projections/api.js';
import { getSignet } from '../signet/stub.js';
import type {
  AssertionResult,
  NamedAssertionResult,
  SimulationReport,
  SimulationScenario,
  SimulationStep,
  SimulationWorld,
  TranscriptEntry,
} from './types.js';

// In-process TenantEmailSender used during a scenario. The shipper
// hands off email-shaped actions here; the simulation captures the
// payload so assertions and the transcript can inspect what would
// have hit the wire.
class CapturingTenantEmailSender implements TenantEmailSender {
  readonly vendor = 'memory';
  readonly sends: { tenantId: string; message: TenantOutboundEmail }[] = [];
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push({ tenantId: args.tenantId, message: args.message });
    return {
      externalId: `sim-email-${this.sends.length}`,
      externalThreadId: args.message.externalThreadId ?? `sim-thr-${this.sends.length}`,
    };
  }
}

export interface RunScenarioArgs {
  readonly scenario: SimulationScenario;
  readonly receptionistTransport: import('../agents/runtime.js').AgentTransport;
}

// Runs a scenario end-to-end. Returns a report containing the
// transcript and assertion outcomes. The runner does NOT throw on
// assertion failure — that's the caller's decision (a vitest test
// expects(report.passed).toBe(true); a CLI tool exits non-zero;
// the operator UI renders a red banner).
export async function runScenario(args: RunScenarioArgs): Promise<SimulationReport> {
  const { scenario, receptionistTransport } = args;

  // Per-scenario adapter instances. The simulation captures every
  // outbound send so the transcript shows what would have hit the
  // wire. These adapters live for the duration of the scenario.
  const telephony = new MemoryTelephony();
  const emailSender = new CapturingTenantEmailSender();

  const world = await scenario.setUp({ receptionistTransport });

  // The simulated business is fully connected: give its tenant the
  // Gmail + Telnyx send capabilities so the Signet capability hard-gate
  // (GAP-F-001) allows drafts at propose time and sends at ship time.
  // Scenarios model an onboarded operator, not a half-configured one;
  // the dedicated unit/integration tests cover the denial path.
  const signet = getSignet();
  await signet.put({
    tenantId: world.tenantId,
    vendor: 'google',
    credentialKey: 'oauth_access_token',
    value: 'simulation-google-oauth-token',
  });
  await signet.put({
    tenantId: world.tenantId,
    vendor: 'telnyx',
    credentialKey: 'sender_number',
    value: '+15555550100',
  });
  // The creds above make the tenant credential-healthy; reconcile security_state
  // so the effective_external_authority security gate reflects it (createTenant
  // defaults a fresh tenant to fail-closed keys_missing — kindex 69d1858ffdd1).
  await reconcileTenantSecurityState({ tenantId: world.tenantId });

  const transcript: TranscriptEntry[] = [];

  // Track the most-recent inbound message per persona so that a
  // subsequent run_receptionist step knows which message to draft a
  // reply to. The map is keyed by persona id.
  const lastInboundByPersona = new Map<string, Message>();

  for (const [stepIndex, step] of scenario.steps.entries()) {
    try {
      const entry = await dispatchStep({
        step,
        stepIndex,
        world,
        receptionistTransport,
        telephony,
        emailSender,
        lastInboundByPersona,
      });
      transcript.push(entry);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ scenarioId: scenario.id, stepIndex, err: msg }, 'simulation step threw');
      transcript.push({
        stepIndex,
        label: step.label,
        personaId: step.personaId,
        kind: step.kind,
        outcome: 'error',
        observations: { error: msg },
      });
    }
  }

  const assertionResults: NamedAssertionResult[] = [];
  for (const a of scenario.assertions) {
    let result: AssertionResult;
    try {
      result = await a.check(world);
    } catch (err) {
      result = {
        passed: false,
        detail: `assertion threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    assertionResults.push({ description: a.description, ...result });
  }

  const passed = assertionResults.every((r) => r.passed);
  return {
    scenarioId: scenario.id,
    description: scenario.description,
    transcript,
    assertions: assertionResults,
    passed,
  };
}

interface DispatchArgs {
  readonly step: SimulationStep;
  readonly stepIndex: number;
  readonly world: SimulationWorld;
  readonly receptionistTransport: import('../agents/runtime.js').AgentTransport;
  readonly telephony: MemoryTelephony;
  readonly emailSender: TenantEmailSender;
  readonly lastInboundByPersona: Map<string, Message>;
}

async function dispatchStep(args: DispatchArgs): Promise<TranscriptEntry> {
  const { step, stepIndex, world, receptionistTransport, telephony, emailSender } = args;
  const base = {
    stepIndex,
    label: step.label,
    personaId: step.personaId,
    kind: step.kind,
  };

  switch (step.kind) {
    case 'inbound_sms': {
      const persona = world.personas.get(step.personaId);
      const phone = persona?.config.phoneE164;
      if (typeof phone !== 'string') {
        return {
          ...base,
          outcome: 'error',
          observations: { error: `persona ${step.personaId} has no phoneE164` },
        };
      }
      const result = await ingestInboundSms({
        tenantId: world.tenantId,
        vendor: 'memory',
        message: {
          fromNumber: phone,
          toNumber: '+15555550000',
          body: step.body,
          receivedAt: new Date(),
          externalId: `sim-${stepIndex}-${Math.random().toString(36).slice(2, 10)}`,
          raw: {},
        },
      });
      if (result.kind === 'inserted') {
        args.lastInboundByPersona.set(step.personaId, result.message);
      }
      return {
        ...base,
        outcome: result.kind,
        observations: {
          messageId: result.kind === 'inserted' ? result.message.id : null,
          customerCreated: result.kind === 'inserted' ? result.customerCreated : false,
        },
      };
    }

    case 'inbound_email': {
      const persona = world.personas.get(step.personaId);
      const email = persona?.config.email;
      if (typeof email !== 'string') {
        return {
          ...base,
          outcome: 'error',
          observations: { error: `persona ${step.personaId} has no email` },
        };
      }
      const customer = await findOrCreateCustomerByEmail(world.tenantId, email);
      let conversation = await findConversationByExternalThread(world.tenantId, 'memory', email);
      if (!conversation) {
        conversation = await createConversation(world.tenantId, {
          customerId: customer.customerId,
          externalThreadVendor: 'memory',
          externalThreadId: email,
        });
      }
      const inserted = await insertInboundEmail(world.tenantId, {
        conversationId: conversation.id,
        customerId: customer.customerId,
        externalId: `sim-email-${stepIndex}-${Math.random().toString(36).slice(2, 10)}`,
        externalVendor: 'memory',
        subject: step.subject,
        bodyText: step.body,
        bodyHtml: null,
        inReplyToExternalId: null,
        receivedAt: new Date(),
      });
      if (inserted) {
        args.lastInboundByPersona.set(step.personaId, inserted);
      }
      return {
        ...base,
        outcome: inserted ? 'inserted' : 'duplicate',
        observations: { messageId: inserted?.id ?? null },
      };
    }

    case 'run_receptionist': {
      const inbound = args.lastInboundByPersona.get(step.personaId);
      if (!inbound) {
        return {
          ...base,
          outcome: 'error',
          observations: { error: `no inbound message recorded for persona ${step.personaId}` },
        };
      }
      const persona = world.personas.get(step.personaId);
      const channel = inbound.channel === 'sms' ? 'sms' : 'email';
      const fromAddress =
        channel === 'sms'
          ? ((persona?.config.phoneE164 as string | undefined) ?? '')
          : ((persona?.config.email as string | undefined) ?? '');
      const recentTimeline = step.loadTimeline
        ? await getConversationTimeline(world.tenantId, inbound.customerId, { limit: 10 })
        : undefined;
      const result = await runReceptionist({
        transport: receptionistTransport,
        input: {
          tenantId: world.tenantId,
          operatorBusinessName: world.tenantName,
          customerId: inbound.customerId,
          conversationId: inbound.conversationId,
          correlationId: inbound.id,
          channel,
          inboundFrom: fromAddress,
          inboundFromAddress: fromAddress,
          inboundSubject: inbound.subject ?? '',
          inboundBody: inbound.body ?? '',
          ...(recentTimeline ? { recentTimeline } : {}),
        },
      });
      return {
        ...base,
        outcome: result.action.actionType,
        observations: {
          actionId: result.action.id,
          actionType: result.action.actionType,
          reviewClass: result.action.reviewClass,
          decision: result.decision.kind,
        },
      };
    }

    case 'review_queue_decide': {
      const customerId = world.customerIds.get(step.personaId);
      if (!customerId) {
        return {
          ...base,
          outcome: 'error',
          observations: { error: `no customer for persona ${step.personaId}` },
        };
      }
      const pending = await listPendingActions(world.tenantId, { customerId });
      const oldest = pending[0];
      if (!oldest) {
        return {
          ...base,
          outcome: 'no_pending_action',
          observations: { customerId },
        };
      }
      const decided = await decideAction(world.tenantId, oldest.id, {
        disposition: step.disposition,
        operatorId: world.operatorId,
        ...(step.payloadFinal !== undefined ? { payloadFinal: step.payloadFinal } : {}),
      });
      return {
        ...base,
        outcome: decided.disposition,
        observations: {
          actionId: decided.id,
          actionType: decided.actionType,
        },
      };
    }

    case 'worker_review_next_pending': {
      const customerId = world.customerIds.get(step.personaId);
      const pending = customerId
        ? await listPendingActions(world.tenantId, { customerId })
        : await listPendingActions(world.tenantId);
      const oldest = pending[0];
      if (!oldest) {
        return {
          ...base,
          outcome: 'no_pending_action',
          observations: { customerId: customerId ?? null },
        };
      }
      const decision = await Promise.resolve(step.decide(oldest));
      const decided = await decideAction(world.tenantId, oldest.id, {
        disposition: decision.disposition,
        operatorId: world.operatorId,
        ...(decision.payloadFinal !== undefined ? { payloadFinal: decision.payloadFinal } : {}),
      });
      return {
        ...base,
        outcome: decided.disposition,
        observations: {
          actionId: decided.id,
          actionType: decided.actionType,
          ...(decision.rationale !== undefined ? { rationale: decision.rationale } : {}),
        },
      };
    }

    case 'ship_outbound': {
      const result = await shipOutboundActions({ emailSender, telephony });
      return {
        ...base,
        outcome: 'cycle_complete',
        observations: {
          considered: result.considered,
          shipped: result.shipped,
          failed: result.failed,
          skippedDependencyUnavailable: result.skippedDependencyUnavailable,
        },
      };
    }

    case 'regulator_read': {
      const persona = world.personas.get(step.personaId);
      const pluginId = persona?.config.pluginId;
      if (typeof pluginId !== 'string') {
        return {
          ...base,
          outcome: 'error',
          observations: {
            error: `regulator persona ${step.personaId} has no pluginId in config`,
          },
        };
      }
      try {
        const result = await readProjection({
          pluginId,
          tenantId: world.tenantId,
          name: step.projection,
          projArgs: step.args ?? {},
        });
        return {
          ...base,
          outcome: 'ok',
          observations: {
            projection: step.projection,
            resultKind: Array.isArray(result) ? `array(${result.length})` : typeof result,
            result,
          },
        };
      } catch (err) {
        return {
          ...base,
          outcome: 'denied',
          observations: {
            projection: step.projection,
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }
  }
}

// Convenience for assertions: pull every action (including completed
// ones) attributed to a persona's customer. Tests can introspect the
// action's disposition, rationale, etc. to verify reeve handled the
// scenario step correctly.
export async function actionsForPersona(
  world: SimulationWorld,
  personaId: string,
): Promise<readonly Action[]> {
  const customerId = world.customerIds.get(personaId);
  if (!customerId) return [];
  return listAllActionsForCustomer(world.tenantId, customerId);
}

async function listAllActionsForCustomer(
  tenantId: TenantId,
  customerId: CustomerId,
): Promise<readonly Action[]> {
  const { withTenant } = await import('../persistence/tenant-context.js');
  const { actionId: toActionId } = await import('../persistence/actions.js');
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{
      id: string;
      action_type: string;
      review_class: string;
      disposition: string;
      payload: Record<string, unknown>;
      payload_final: Record<string, unknown> | null;
      rationale: Record<string, unknown>;
      shipped_at: Date | null;
      external_send_id: string | null;
    }>(
      `SELECT id, action_type, review_class, disposition, payload, payload_final,
              rationale, shipped_at, external_send_id
         FROM actions
        WHERE customer_id = $1
        ORDER BY created_at ASC`,
      [customerId],
    );
    // Cast through never to reuse the existing Action shape without
    // importing every column into this convenience query.
    return result.rows.map(
      (row) =>
        ({
          id: toActionId(row.id),
          actionType: row.action_type,
          reviewClass: row.review_class as Action['reviewClass'],
          disposition: row.disposition as Action['disposition'],
          payload: row.payload,
          payloadFinal: row.payload_final,
          rationale: row.rationale,
          shippedAt: row.shipped_at,
          externalSendId: row.external_send_id,
        }) as unknown as Action,
    );
  });
}
