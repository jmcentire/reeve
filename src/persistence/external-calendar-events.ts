// External calendar event persistence. Faithful copy of events from a
// vendor calendar (currently Google). Upsert semantics on (tenant,
// vendor, calendar, external_id) so re-polls update in place.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface ExternalCalendarEvent {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly externalVendor: string;
  readonly externalCalendarId: string;
  readonly externalId: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly location: string | null;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly isAllDay: boolean;
  readonly organizerEmail: string | null;
  readonly attendeeEmails: readonly string[];
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  readonly vendorUpdatedAt: Date | null;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly external_vendor: string;
  readonly external_calendar_id: string;
  readonly external_id: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly location: string | null;
  readonly starts_at: Date;
  readonly ends_at: Date;
  readonly is_all_day: boolean;
  readonly organizer_email: string | null;
  readonly attendee_emails: string[];
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  readonly vendor_updated_at: Date | null;
}

function rowToEvent(row: Row): ExternalCalendarEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    externalVendor: row.external_vendor,
    externalCalendarId: row.external_calendar_id,
    externalId: row.external_id,
    summary: row.summary,
    description: row.description,
    location: row.location,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    isAllDay: row.is_all_day,
    organizerEmail: row.organizer_email,
    attendeeEmails: row.attendee_emails,
    status: row.status,
    vendorUpdatedAt: row.vendor_updated_at,
  };
}

export interface UpsertExternalCalendarEventArgs {
  readonly externalVendor: string;
  readonly externalCalendarId: string;
  readonly externalId: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly location: string | null;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly isAllDay: boolean;
  readonly organizerEmail: string | null;
  readonly attendeeEmails: readonly string[];
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  readonly vendorUpdatedAt: Date | null;
  readonly raw: Record<string, unknown>;
}

export interface UpsertOutcome {
  readonly event: ExternalCalendarEvent;
  // 'inserted' on first sight; 'updated' on every subsequent upsert (even
  // if the payload is unchanged — Postgres can't distinguish).
  readonly action: 'inserted' | 'updated';
}

export async function upsertExternalCalendarEvent(
  tenantId: TenantId,
  args: UpsertExternalCalendarEventArgs,
): Promise<UpsertOutcome> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row & { xmax: string }>(
      `INSERT INTO external_calendar_events (
          tenant_id, external_vendor, external_calendar_id, external_id,
          summary, description, location,
          starts_at, ends_at, is_all_day,
          organizer_email, attendee_emails,
          status, vendor_updated_at, raw
        )
        VALUES (
          $1, $2, $3, $4,
          $5, $6, $7,
          $8, $9, $10,
          $11, $12::citext[],
          $13, $14, $15
        )
        ON CONFLICT (tenant_id, external_vendor, external_calendar_id, external_id)
          DO UPDATE SET
            summary = EXCLUDED.summary,
            description = EXCLUDED.description,
            location = EXCLUDED.location,
            starts_at = EXCLUDED.starts_at,
            ends_at = EXCLUDED.ends_at,
            is_all_day = EXCLUDED.is_all_day,
            organizer_email = EXCLUDED.organizer_email,
            attendee_emails = EXCLUDED.attendee_emails,
            status = EXCLUDED.status,
            vendor_updated_at = EXCLUDED.vendor_updated_at,
            raw = EXCLUDED.raw
        RETURNING
          id, tenant_id, external_vendor, external_calendar_id, external_id,
          summary, description, location,
          starts_at, ends_at, is_all_day,
          organizer_email::text AS organizer_email,
          attendee_emails::text[] AS attendee_emails,
          status, vendor_updated_at, xmax`,
      [
        tenantId,
        args.externalVendor,
        args.externalCalendarId,
        args.externalId,
        args.summary,
        args.description,
        args.location,
        args.startsAt.toISOString(),
        args.endsAt.toISOString(),
        args.isAllDay,
        args.organizerEmail,
        args.attendeeEmails,
        args.status,
        args.vendorUpdatedAt ? args.vendorUpdatedAt.toISOString() : null,
        args.raw,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('upsert external_calendar_events returned no row');
    // xmax = '0' means INSERT, non-zero means UPDATE. This is a documented
    // Postgres internal but stable enough for upsert outcome detection.
    const action: UpsertOutcome['action'] = row.xmax === '0' ? 'inserted' : 'updated';
    return { event: rowToEvent(row), action };
  });
}

export async function getExternalCalendarEventByExternalId(
  tenantId: TenantId,
  externalVendor: string,
  externalCalendarId: string,
  externalId: string,
): Promise<ExternalCalendarEvent | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, external_vendor, external_calendar_id, external_id,
              summary, description, location,
              starts_at, ends_at, is_all_day,
              organizer_email::text AS organizer_email,
              attendee_emails::text[] AS attendee_emails,
              status, vendor_updated_at
         FROM external_calendar_events
        WHERE external_vendor = $1
          AND external_calendar_id = $2
          AND external_id = $3`,
      [externalVendor, externalCalendarId, externalId],
    );
    const row = result.rows[0];
    return row ? rowToEvent(row) : null;
  });
}
