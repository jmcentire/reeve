// Agent orchestrator. Given an inbound message, picks the right role
// and runs it. v0 has one role (receptionist); v0.1 will classify
// intent first and route to scheduler / pricing / collections /
// summarizer based on the result.
//
// The orchestrator does not own the LLM transport — it's injected so
// tests can substitute a stub and so production can swap the model
// per-tenant if we ever need to.

import type { CustomerId, TenantId } from '../domain/types.js';
import { publishActionNeedsReview } from '../notifications/action-events.js';
import {
  NOOP_NOTIFICATION_PUBLISHER,
  type NotificationPublisher,
} from '../notifications/publisher.js';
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
  // Optional. When provided, fires action_needs_review to every
  // active operator whose role can decide on the resulting action's
  // category. Defaults to a noop so existing callers (and the bulk
  // of the test suite) don't need to thread it through.
  readonly notifications?: NotificationPublisher;
  readonly baseUrl?: string;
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
      channel: 'email',
      inboundFrom,
      inboundFromAddress: fromAddress,
      inboundSubject: args.inboundSubject,
      inboundBody: args.inboundBody,
    },
  });

  await linkMessageToAction(args.tenantId, args.messageId, result.action.id);
  await fireActionNeedsReview(args, result);
  return result;
}

async function fireActionNeedsReview(
  args: {
    readonly notifications?: NotificationPublisher;
    readonly baseUrl?: string;
    readonly tenantId: TenantId;
  },
  result: ReceptionistRunResult,
): Promise<void> {
  const publisher = args.notifications ?? NOOP_NOTIFICATION_PUBLISHER;
  const baseUrl = args.baseUrl ?? '';
  await publishActionNeedsReview({
    publisher,
    tenantId: args.tenantId,
    action: result.action,
    baseUrl,
  });
}

export interface OrchestrateInboundSmsArgs {
  readonly transport: AgentTransport;
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly messageId: MessageId;
  readonly customerId: CustomerId;
  readonly conversationId: ConversationId;
  readonly customerPhone: string | null;
  readonly customerDisplayName: string | null;
  readonly inboundBody: string;
  readonly notifications?: NotificationPublisher;
  readonly baseUrl?: string;
}

export type OrchestrateInboundSmsResult = ReceptionistRunResult;

export interface OrchestrateInboundVoiceArgs {
  readonly transport: AgentTransport;
  readonly tenantId: TenantId;
  readonly tenantName: string;
  readonly messageId: MessageId;
  readonly customerId: CustomerId;
  readonly conversationId: ConversationId;
  readonly customerPhone: string | null;
  readonly customerDisplayName: string | null;
  // The transcript. The operator-visible artifact is in messages.body;
  // the actual recording bytes live in R2 and are linked via voice_calls.
  readonly transcript: string;
  readonly notifications?: NotificationPublisher;
  readonly baseUrl?: string;
}

export type OrchestrateInboundVoiceResult = ReceptionistRunResult;

// Routes a transcribed voicemail to the receptionist. The agent sees
// channel='voice' (which exposes the SMS reply tool — voicemails are
// replied to by SMS in v0) and a user-context block labeled
// "Inbound voicemail (transcribed)".
export async function orchestrateInboundVoice(
  args: OrchestrateInboundVoiceArgs,
): Promise<OrchestrateInboundVoiceResult> {
  const fromPhone = args.customerPhone ?? '';
  const fromDisplay = args.customerDisplayName ?? fromPhone;
  const inboundFrom =
    fromDisplay && fromPhone && fromDisplay !== fromPhone
      ? `${fromDisplay} <${fromPhone}>`
      : fromPhone;

  const result = await runReceptionist({
    transport: args.transport,
    input: {
      tenantId: args.tenantId,
      operatorBusinessName: args.tenantName,
      customerId: args.customerId,
      conversationId: args.conversationId,
      correlationId: args.messageId,
      channel: 'voice',
      inboundFrom,
      inboundFromAddress: fromPhone,
      inboundSubject: '',
      inboundBody: args.transcript,
    },
  });

  await linkMessageToAction(args.tenantId, args.messageId, result.action.id);
  await fireActionNeedsReview(args, result);
  return result;
}

// Routes an inbound SMS to the receptionist. SMS doesn't have a subject;
// the inboundFrom is just the phone number (with the customer's display
// name prepended when known).
export async function orchestrateInboundSms(
  args: OrchestrateInboundSmsArgs,
): Promise<OrchestrateInboundSmsResult> {
  const fromPhone = args.customerPhone ?? '';
  const fromDisplay = args.customerDisplayName ?? fromPhone;
  const inboundFrom =
    fromDisplay && fromPhone && fromDisplay !== fromPhone
      ? `${fromDisplay} <${fromPhone}>`
      : fromPhone;

  const result = await runReceptionist({
    transport: args.transport,
    input: {
      tenantId: args.tenantId,
      operatorBusinessName: args.tenantName,
      customerId: args.customerId,
      conversationId: args.conversationId,
      correlationId: args.messageId,
      channel: 'sms',
      inboundFrom,
      inboundFromAddress: fromPhone,
      inboundSubject: '',
      inboundBody: args.inboundBody,
    },
  });

  await linkMessageToAction(args.tenantId, args.messageId, result.action.id);
  await fireActionNeedsReview(args, result);
  return result;
}
