// Public-holiday lookup. Used by the TCPA quiet-hours gate (some
// states extend quiet hours on holidays), by the scheduler (don't
// auto-propose appointments on Christmas Day), and by recurring-
// reminder timing (move the day-before reminder when "tomorrow"
// is a federal holiday).
//
// Data source in production: Nager.Date public API
// (https://date.nager.at) — free, no key, daily-cached. Memory
// implementation for tests.

export interface PublicHoliday {
  readonly date: string; // ISO 'YYYY-MM-DD'
  readonly localName: string;
  readonly englishName: string;
  readonly countryCode: string; // ISO 3166-1 alpha-2
  readonly fixed: boolean;
  readonly global: boolean; // observed nationwide
  readonly counties?: readonly string[]; // ISO subdivision codes (e.g., 'US-MA')
  readonly types: readonly HolidayType[];
}

export type HolidayType = 'Public' | 'Bank' | 'School' | 'Authorities' | 'Optional' | 'Observance';

export interface HolidaysAdapter {
  // Returns all public holidays in the specified year for the
  // country. Caller is expected to cache; the adapter doesn't.
  forYear(args: { country: string; year: number }): Promise<readonly PublicHoliday[]>;

  // True iff `date` (YYYY-MM-DD) is a public holiday in the country.
  // Convenience wrapper over forYear.
  isHoliday(args: {
    country: string;
    date: string;
    subdivision?: string;
  }): Promise<PublicHoliday | null>;
}
