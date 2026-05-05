// Draft cycle. Picks up inbound messages that have not yet been drafted
// (action_id IS NULL), runs the orchestrator on each, and links the
// resulting action back to the message.
//
// Lives next to poll-gmail and outbound-action; same shape:
//   1. Privileged cross-tenant query lists messages needing a draft.
//   2. Per message, run the orchestrator (which calls the LLM).
//   3. On success, the action is created and linked.
//   4. On failure, log and continue — the message stays undrafted and
//      will reappear on the next cycle.
//
// The cycle handler is decoupled from pg-boss; tests run it directly
// with stub transports.

import {
  orchestrateInboundEmail,
  orchestrateInboundSms,
  orchestrateInboundVoice,
} from '../agents/orchestrator.js';
import type { AgentTransport } from '../agents/runtime.js';
import type { NotificationPublisher } from '../notifications/publisher.js';
import { logger } from '../observability/logger.js';
import { type MessageId, listInboundMessagesNeedingDraft } from '../persistence/messages.js';

export interface DraftPendingMessagesArgs {
  readonly transport: AgentTransport;
  readonly limit?: number;
  // Optional publisher for action_needs_review notifications. When
  // omitted (e.g. some test fixtures), the orchestrator falls back
  // to the noop publisher so existing callers keep working without
  // having to thread a value through.
  readonly notifications?: NotificationPublisher;
  readonly baseUrl?: string;
}

export interface DraftPendingMessagesResult {
  readonly considered: number;
  readonly drafted: number;
  readonly skipped: number;
  readonly errors: ReadonlyArray<{ messageId: MessageId; error: string }>;
}

export async function draftPendingMessages(
  args: DraftPendingMessagesArgs,
): Promise<DraftPendingMessagesResult> {
  const messages = await listInboundMessagesNeedingDraft(args.limit ?? 50);
  let drafted = 0;
  let skipped = 0;
  const errors: Array<{ messageId: MessageId; error: string }> = [];

  for (const msg of messages) {
    if (!msg.body) {
      // We don't draft replies to bodyless messages — receptionist
      // would have nothing meaningful to read. Leave undrafted; future
      // cycles re-evaluate (in case the body lands later via reprocessing).
      skipped += 1;
      continue;
    }
    try {
      const notif = args.notifications;
      const baseUrl = args.baseUrl;
      if (msg.channel === 'sms') {
        await orchestrateInboundSms({
          transport: args.transport,
          tenantId: msg.tenantId,
          tenantName: msg.tenantName,
          messageId: msg.id,
          customerId: msg.customerId,
          conversationId: msg.conversationId,
          customerPhone: msg.customerPhone,
          customerDisplayName: msg.customerDisplayName,
          inboundBody: msg.body,
          ...(notif ? { notifications: notif } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        });
      } else if (msg.channel === 'voice') {
        await orchestrateInboundVoice({
          transport: args.transport,
          tenantId: msg.tenantId,
          tenantName: msg.tenantName,
          messageId: msg.id,
          customerId: msg.customerId,
          conversationId: msg.conversationId,
          customerPhone: msg.customerPhone,
          customerDisplayName: msg.customerDisplayName,
          transcript: msg.body,
          ...(notif ? { notifications: notif } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        });
      } else {
        await orchestrateInboundEmail({
          transport: args.transport,
          tenantId: msg.tenantId,
          tenantName: msg.tenantName,
          messageId: msg.id,
          customerId: msg.customerId,
          conversationId: msg.conversationId,
          customerEmail: msg.customerEmail,
          customerDisplayName: msg.customerDisplayName,
          inboundSubject: msg.subject ?? '',
          inboundBody: msg.body,
          ...(notif ? { notifications: notif } : {}),
          ...(baseUrl ? { baseUrl } : {}),
        });
      }
      drafted += 1;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn({ messageId: msg.id, err: reason }, 'draft cycle: orchestrator failed');
      errors.push({ messageId: msg.id, error: reason });
    }
  }

  return {
    considered: messages.length,
    drafted,
    skipped,
    errors,
  };
}
