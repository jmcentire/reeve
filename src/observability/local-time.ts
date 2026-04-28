// Tiny IANA-timezone helpers for cycles that fire at "local 6 AM" or
// otherwise need to think in a tenant's local time. Built on
// Intl.DateTimeFormat so DST transitions are handled by the platform's
// tz database rather than by hand.

export interface LocalClock {
  readonly localDate: string; // YYYY-MM-DD in the given tz
  readonly hour: number; // 0-23
  readonly minute: number; // 0-59
}

// Returns the local clock components for `date` in `timeZone`. Pass a
// stable `date` to make this fully deterministic (tests do exactly this).
export function localClockIn(date: Date, timeZone: string): LocalClock {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = fmt.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  const localDate = `${get('year')}-${get('month')}-${get('day')}`;
  const hour = Number.parseInt(get('hour'), 10);
  // Intl emits '24' for midnight in some locales; normalize to 0.
  const normalizedHour = Number.isFinite(hour) ? hour % 24 : 0;
  const minute = Number.parseInt(get('minute'), 10);
  return {
    localDate,
    hour: normalizedHour,
    minute: Number.isFinite(minute) ? minute : 0,
  };
}
