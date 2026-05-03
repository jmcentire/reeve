// Time-zone resolution interface. Takes a tenant's timezone (or a
// location hint) and returns the IANA tz id plus the current local
// time. Used by the TCPA quiet-hours gate (must compute local time
// at the *customer* address, not just the tenant timezone) and by
// after-hours surcharge math.
//
// Implementation lives in `node.ts` using Node's built-in Intl
// machinery — no external API. Memory implementation in `memory.ts`
// for tests.

export interface TimeZoneInfo {
  readonly ianaName: string; // e.g. 'America/New_York'
  readonly utcOffsetMinutes: number; // current offset including DST
  readonly nowLocal: Date; // wall-clock time in the named zone
  readonly isDst: boolean;
}

export interface TimeZoneAdapter {
  // Resolve current state for an explicitly named zone.
  fromIanaName(name: string): Promise<TimeZoneInfo>;

  // Resolve current state from a US ZIP code. Used when the customer
  // address has a ZIP but no tenant-stored timezone. Returns null
  // when the ZIP is malformed or out of supported range; callers
  // fall back to the tenant timezone in that case.
  fromUsZip(zip: string): Promise<TimeZoneInfo | null>;
}
