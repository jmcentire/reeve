// Inbound calendar interface. Tenant-scoped; each implementation knows
// how to read calendar events on behalf of a tenant using credentials
// from the Signet vault.
//
// Cursor model: opaque to the caller. Implementations advance it based
// on the vendor's "updated since" semantics (Google Calendar's
// updatedMin parameter, etc.). Round-tripped unchanged on the next poll.

import type { TenantId } from '../../domain/types.js';

export interface CalendarEvent {
  readonly externalId: string; // vendor's event id
  readonly externalCalendarId: string; // 'primary' or vendor-specific calendar id
  readonly summary: string | null;
  readonly description: string | null;
  readonly location: string | null;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly isAllDay: boolean;
  readonly organizerEmail: string | null;
  readonly attendeeEmails: readonly string[]; // bare emails (citext-comparable)
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  // The vendor's update timestamp. Used to advance the cursor; also
  // useful for newest-wins conflict resolution if we ever upsert from
  // multiple sources.
  readonly vendorUpdatedAt: Date | null;
  // Vendor-specific payload for round-tripping (recurrence rules,
  // hangout link, etc.). Trimmed to a JSON-safe subset.
  readonly raw: Record<string, unknown>;
}

export interface FetchCalendarArgs {
  readonly tenantId: TenantId;
  // Opaque cursor from the previous fetch. null/undefined on first call.
  readonly cursor?: string | null;
  // Backstop for first-time polls: don't ingest events updated before this.
  readonly bootstrapSince?: Date;
  // Soft cap on number of events returned in one fetch.
  readonly limit?: number;
}

export interface FetchCalendarResult {
  readonly events: readonly CalendarEvent[];
  // Opaque cursor to pass on the next fetch.
  readonly nextCursor: string;
  // True if there are more events beyond the limit.
  readonly hasMore: boolean;
}

export interface CalendarFetcher {
  readonly vendor: string;
  fetch(args: FetchCalendarArgs): Promise<FetchCalendarResult>;
}
