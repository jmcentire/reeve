// Inbound email interface. Tenant-scoped; each implementation knows how
// to read messages on behalf of a tenant using credentials from the
// Signet vault.
//
// Polling vs. push: v0 polls. v0.1+ may swap to push (Gmail Pub/Sub,
// IMAP IDLE, etc.) under the same interface; the polling adapter is a
// drop-in. Cursor opacity is the contract — callers pass the previous
// cursor back unchanged on the next poll.

import type { TenantId } from '../../domain/types.js';

export interface InboundEmailMessage {
  readonly externalId: string; // vendor's message id (gmail msg id)
  readonly externalThreadId: string; // vendor's thread id
  readonly from: string; // RFC 5322 address ("Bob <bob@example.com>")
  readonly fromAddress: string; // bare email (bob@example.com), citext-comparable
  readonly to: readonly string[];
  readonly subject: string;
  readonly bodyText: string | null;
  readonly bodyHtml: string | null;
  readonly receivedAt: Date;
  readonly inReplyToExternalId: string | null;
  // Vendor-specific extras for round-tripping (e.g., Gmail historyId)
  readonly raw: Record<string, unknown>;
}

export interface FetchInboundArgs {
  readonly tenantId: TenantId;
  // Opaque cursor from the previous fetch. null/undefined on first call.
  readonly cursor?: string | null;
  // Backstop for first-time polls or when the cursor is lost: don't ingest
  // messages older than this. Vendor-specific implementations interpret
  // it however they support.
  readonly bootstrapSince?: Date;
  // Soft cap on the number of messages returned in one fetch.
  readonly limit?: number;
}

export interface FetchInboundResult {
  readonly messages: readonly InboundEmailMessage[];
  // Opaque cursor to pass on the next fetch. Implementations choose what
  // it represents (history id, last-message timestamp, etc.).
  readonly nextCursor: string;
  // True if there are more messages beyond the limit; caller may want to
  // re-poll immediately.
  readonly hasMore: boolean;
}

export interface InboundEmailFetcher {
  readonly vendor: string;
  fetch(args: FetchInboundArgs): Promise<FetchInboundResult>;
}
