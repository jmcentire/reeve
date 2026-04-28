// Agent orchestrator. Given an inbound message, picks the right role
// and runs it. v0 has one role (receptionist); v0.1 will classify
// intent first and route to scheduler / pricing / collections /
// summarizer based on the result.
//
// The orchestrator does not own the LLM transport — it's injected so
// tests can substitute a stub and so production can swap the model
// per-tenant if we ever need to.

import type { CustomerId, TenantId } from '../domain/types.js';
import type { ConversationId } from '../persistence/conversations.js';
import { type MessageId, linkMessageToAction } from '../persistence/messages.js';
import { type ReceptionistRunResult, runReceptionist } from './receptionist.js';
import type { AgentTransport } from './runtime.js';

export interface OrchestrateInboundEmailArgs {
  readonly transport: AgentTransport;
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly messageId: MessageId;
  readonly customerId: CustomerId;
  readonly conversationId: ConversationId;
  readonly customerEmail: string | null;
  readonly customerDisplayName: string | null;
  readonly inboundSubject: string;
  readonly inboundBody: string;
}

export type OrchestrateInboundEmailResult = ReceptionistRunResult;

// Routes an inbound email to the right role and persists the resulting
// action. For v0 the route is fixed to the receptionist. The returned
// action is also linked back to the message via messages.action_id, so
// the next draft cycle skips it.
export async function orchestrateInboundEmail(
  args: OrchestrateInboundEmailArgs,
): Promise<OrchestrateInboundEmailResult> {
  const fromAddress = (args.customerEmail ?? '').toLowerCase();
  const fromDisplay = args.customerDisplayName ?? fromAddress;
  const inboundFrom = fromDisplay && fromAddress ? `${fromDisplay} <${fromAddress}>` : fromAddress;

  const result = await runReceptionist({
    transport: args.transport,
    input: {
      tenantId: args.tenantId,
      operatorBusinessName: args.tenantName,
      customerId: args.customerId,
      conversationId: args.conversationId,
      correlationId: args.messageId,
      inboundFrom,
      inboundFromAddress: fromAddress,
      inboundSubject: args.inboundSubject,
      inboundBody: args.inboundBody,
    },
  });

  await linkMessageToAction(args.tenantId, args.messageId, result.action.id);
  return result;
}
