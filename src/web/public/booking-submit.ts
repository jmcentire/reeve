// Booking-submission orchestration. Pure-ish — no HTTP, no JSX. The
// route handler in booking.tsx parses the form and calls
// submitBookingRequest; the integration test calls it directly.
//
// Sequence:
//   1. Resolve tenant by published slug (404 caller-side if missing).
//   2. Find or create the customer (no auto-attach of phone to an
//      existing customer record — defense against identity spoofing
//      that the simulacrum specifically flagged).
//   3. Create a per-submission conversation (unique externalThreadId
//      so each booking request is its own thread, not appended to
//      prior ones).
//   4. Insert an inbound 'web' message capturing the booking text.
//   5. Insert a request_appointment action with the structured
//      payload + untrusted-input rationale.
//   6. Caller fans out the action_needs_review notification.

import { randomUUID } from 'node:crypto';
import type { CustomerId, TenantId } from '../../domain/types.js';
import { type Action, createAction } from '../../persistence/actions.js';
import { createConversation } from '../../persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../persistence/customer-emails.js';
import { findOrCreateCustomerByPhone } from '../../persistence/customer-phones.js';
import { insertInboundWeb } from '../../persistence/messages.js';
import { getSignet } from '../../signet/stub.js';

export const BOOKING_VENDOR_KEY = 'public_booking';

export interface SubmitBookingArgs {
  readonly tenantId: TenantId;
  readonly slug: string;
  readonly serviceName: string | null;
  readonly preferredWindowText: string;
  readonly notes: string;
  readonly contactName: string;
  readonly contactEmail: string | null;
  readonly contactPhoneE164: string | null;
  readonly contactPhoneRaw: string | null;
  readonly meta: {
    readonly ip: string;
    readonly userAgent: string | null;
    readonly referer: string | null;
  };
}

export interface SubmitBookingResult {
  readonly action: Action;
  readonly customerId: CustomerId;
  readonly customerWasCreated: boolean;
  readonly phoneAttached: boolean;
  readonly phoneUnverified: string | null;
}

export async function submitBookingRequest(args: SubmitBookingArgs): Promise<SubmitBookingResult> {
  // Customer linkage. Email is the more stable channel; if both
  // are present, prefer email and stash the phone in payload only
  // if the customer record didn't already have an attached phone.
  let customerId: CustomerId;
  let customerWasCreated = false;
  let phoneAttached = false;
  let phoneUnverified: string | null = null;

  if (args.contactEmail) {
    const result = await findOrCreateCustomerByEmail(
      args.tenantId,
      args.contactEmail,
      args.contactName.trim() || null,
    );
    customerId = result.customerId;
    customerWasCreated = result.created;
    if (args.contactPhoneE164) {
      // Defense: only attach the phone when we *just* created the
      // customer. If the customer already existed and the phone
      // doesn't match an existing record, treat the submitted phone
      // as unverified — operator decides on review.
      if (result.created) {
        const { attachPhoneToCustomer } = await import('../../persistence/customer-phones.js');
        await attachPhoneToCustomer(args.tenantId, customerId, args.contactPhoneE164);
        phoneAttached = true;
      } else {
        phoneUnverified = args.contactPhoneRaw ?? args.contactPhoneE164;
      }
    }
  } else if (args.contactPhoneE164) {
    const result = await findOrCreateCustomerByPhone(
      args.tenantId,
      args.contactPhoneE164,
      args.contactName.trim() || null,
    );
    customerId = result.customerId;
    customerWasCreated = result.created;
    phoneAttached = result.created;
    if (!result.created && args.contactPhoneRaw) {
      // Phone matched an existing customer — record only as
      // unverified label since the customer already has it on file.
      phoneUnverified = null;
    }
  } else {
    throw new Error(
      'submitBookingRequest: at least one of contactEmail / contactPhoneE164 is required',
    );
  }

  // Per-submission conversation. The externalThreadId is a fresh
  // UUID — never collides with prior bookings from the same
  // customer. Each booking is its own thread.
  const externalThreadId = randomUUID();
  const conversation = await createConversation(args.tenantId, {
    customerId,
    externalThreadId,
    externalThreadVendor: BOOKING_VENDOR_KEY,
  });

  // Inbound web message capturing the booking content. Subject is
  // the service name when present, else a generic 'Booking request.'
  const subject = args.serviceName ? `Booking request: ${args.serviceName}` : 'Booking request';
  const bodyText = renderBookingMessageBody(args);
  const message = await insertInboundWeb(args.tenantId, {
    conversationId: conversation.id,
    customerId,
    externalId: externalThreadId,
    externalVendor: BOOKING_VENDOR_KEY,
    bodyText,
    subject,
    receivedAt: new Date(),
  });
  if (!message) {
    throw new Error(
      `submitBookingRequest: insertInboundWeb returned null for vendor=${BOOKING_VENDOR_KEY} externalId=${externalThreadId}`,
    );
  }

  // Action — pending, sensitive, untrusted-input frame in rationale.
  const proposalAuthority = await getSignet().preflight({
    tenantId: args.tenantId,
    actionType: 'request_appointment',
  });
  const action = await createAction(args.tenantId, {
    proposedBy: 'receptionist',
    actionType: 'request_appointment',
    reviewClass: 'sensitive',
    confidence: 0.5,
    payload: {
      source: 'public_booking_form',
      slug: args.slug,
      service: { name: args.serviceName },
      preferred_window_text: args.preferredWindowText,
      notes: args.notes,
      contact: {
        name: args.contactName,
        email: args.contactEmail,
        phone_e164: args.contactPhoneE164,
        phone_unverified: phoneUnverified,
        phone_attached: phoneAttached,
      },
      meta: {
        submitted_at: new Date().toISOString(),
        ip: args.meta.ip,
        user_agent: args.meta.userAgent,
        referer: args.meta.referer,
        customer_was_created: customerWasCreated,
      },
    },
    rationale: {
      via: 'public_booking_form',
      slug: args.slug,
      untrusted_input: true,
    },
    proposalAuthority,
    customerId,
    conversationId: conversation.id,
    correlationId: message.id,
  });

  return {
    action,
    customerId,
    customerWasCreated,
    phoneAttached,
    phoneUnverified,
  };
}

function renderBookingMessageBody(args: SubmitBookingArgs): string {
  const lines: string[] = [];
  lines.push(`Booking request from ${args.contactName || '(no name given)'}`);
  if (args.contactEmail) lines.push(`Email: ${args.contactEmail}`);
  if (args.contactPhoneE164) lines.push(`Phone: ${args.contactPhoneE164}`);
  lines.push('');
  if (args.serviceName) {
    lines.push(`Requested service: ${args.serviceName}`);
  } else {
    lines.push('Requested service: (not specified)');
  }
  if (args.preferredWindowText.trim()) {
    lines.push(`Preferred window: ${args.preferredWindowText.trim()}`);
  }
  if (args.notes.trim()) {
    lines.push('');
    lines.push('Notes from customer:');
    lines.push(args.notes.trim());
  }
  return lines.join('\n');
}
