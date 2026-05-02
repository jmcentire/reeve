// Inbound-SMS orchestrator. Given a parsed inbound SMS from the
// telephony adapter, threads the message through:
//
//   1. find-or-create the customer by their phone number,
//   2. find-or-create the SMS conversation for (tenant, vendor, phone),
//   3. insert the message (idempotent on vendor+external_id),
//
// and returns the persisted message. The caller (the webhook route)
// translates the result into an HTTP response and is responsible for
// downstream work like queueing the receptionist agent for a draft.
//
// We do NOT run the receptionist here. Sprint 3 part 3d wires the
// inbound-message job → receptionist loop. Keeping this orchestrator
// thin makes the webhook route's behavior easy to reason about: it
// records, it doesn't run an LLM in the request path.

import type { InboundSmsMessage } from '../adapters/telephony/interface.js';
import { isStartKeyword, isStopKeyword } from '../compliance/tcpa.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import {
  createConversation,
  findConversationByExternalThread,
} from '../persistence/conversations.js';
import { findOrCreateCustomerByPhone, recordPhoneConsent } from '../persistence/customer-phones.js';
import { insertInboundSms } from '../persistence/messages.js';
import type { Message } from '../persistence/messages.js';

export interface IngestInboundSmsArgs {
  readonly tenantId: TenantId;
  readonly vendor: string; // 'telnyx' for now
  readonly message: InboundSmsMessage;
}

export type IngestInboundSmsResult =
  | { readonly kind: 'inserted'; readonly message: Message; readonly customerCreated: boolean }
  | { readonly kind: 'duplicate' };

// Idempotent. A webhook retry from the vendor produces 'duplicate' on
// the second call (same external_id) without creating a second
// customer or a second conversation row.
export async function ingestInboundSms(
  args: IngestInboundSmsArgs,
): Promise<IngestInboundSmsResult> {
  const { tenantId, vendor, message } = args;

  const customerResult = await findOrCreateCustomerByPhone(tenantId, message.fromNumber);
  const customerId = customerResult.customerId;

  // SMS conversations are keyed (vendor, customer-phone). Two different
  // customer phones produce two conversations even if the same customer
  // person owns both — that's a merge concern handled out-of-band by
  // the operator.
  let conversation = await findConversationByExternalThread(tenantId, vendor, message.fromNumber);
  if (!conversation) {
    conversation = await createConversation(tenantId, {
      customerId,
      externalThreadVendor: vendor,
      externalThreadId: message.fromNumber,
    });
  }

  const inserted = await insertInboundSms(tenantId, {
    conversationId: conversation.id,
    customerId,
    externalId: message.externalId,
    externalVendor: vendor,
    bodyText: message.body,
    receivedAt: message.receivedAt,
  });

  if (!inserted) {
    logger.debug(
      { tenantId, vendor, externalId: message.externalId },
      'inbound sms: duplicate (already ingested)',
    );
    return { kind: 'duplicate' };
  }

  // TCPA keyword handling. STOP / UNSUBSCRIBE / etc. revokes consent
  // unconditionally — applied even when TCPA isn't activated for the
  // tenant, because the keywords are an industry-standard signal and
  // revoking when the customer asked is always correct. Reciprocally,
  // a customer-initiated thread implies consent for transactional
  // replies; we record 'granted' on first inbound when consent is
  // unknown (do not overwrite an already-revoked state).
  if (isStopKeyword(message.body)) {
    await recordPhoneConsent(tenantId, {
      phoneE164: message.fromNumber,
      state: 'revoked',
      source: 'stop_keyword',
    });
  } else if (isStartKeyword(message.body)) {
    await recordPhoneConsent(tenantId, {
      phoneE164: message.fromNumber,
      state: 'granted',
      source: 'explicit_optin',
    });
  }
  // Note: implied-consent capture on first inbound is intentionally
  // NOT done here. The customer-initiated nature of this message is
  // already a signal the agent and shipper can use ("this is a
  // transactional reply on an active thread"); we don't need to flip
  // the persistent consent_state to 'granted' on every first ping,
  // which would overwrite an explicit prior revocation if the
  // customer texts again later.

  return {
    kind: 'inserted',
    message: inserted,
    customerCreated: customerResult.created,
  };
}
