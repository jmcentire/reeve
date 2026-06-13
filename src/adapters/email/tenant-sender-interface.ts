// Tenant-scoped outbound email. The operator's connected Gmail account
// sends on their behalf using their stored OAuth tokens. Distinct from
// the system-level EmailSender (Resend), which sends from
// hello@reeve.tools for magic links and platform notifications.

import type { TenantId } from '../../domain/types.js';

export interface TenantOutboundEmail {
  readonly to: string;
  readonly cc?: readonly string[];
  readonly subject: string;
  readonly bodyText: string;
  // Optional: thread the reply into an existing conversation by including
  // the original message's RFC 5322 Message-ID (without angle brackets is
  // fine; we wrap when serializing).
  readonly inReplyToMessageId?: string;
  // Vendor-specific: Gmail thread ID. Including this keeps the reply in
  // the same Gmail thread instead of starting a new one.
  readonly externalThreadId?: string;
}

export interface TenantOutboundResult {
  readonly externalId: string; // vendor's message id (e.g. Gmail message id)
  readonly externalThreadId: string; // vendor's thread id
}

export interface TenantEmailSender {
  readonly vendor: string;
  send(args: {
    tenantId: TenantId;
    message: TenantOutboundEmail;
    // GAP-F-007: deterministic idempotency key derived from the source
    // action / operation id. Gmail has no native Idempotency-Key header,
    // so the adapter uses this to check-then-send: probe the user's
    // mailbox for an already-sent message carrying this key (stamped as a
    // custom header) and skip the send if found. Optional so non-shipper
    // callers need not supply one.
    idempotencyKey?: string;
  }): Promise<TenantOutboundResult>;
}
