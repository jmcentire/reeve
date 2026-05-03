// Production timezone adapter built on Node's Intl machinery —
// no external API, no rate limit, no key. The tz database is
// bundled with Node (>=22) and is updated with each release.
//
// US-ZIP-to-IANA resolution uses a coarse static table. The
// continental US has roughly 9 timezone-touching boundaries; we
// approximate by ZIP-prefix. Edge cases (Indiana counties on
// Eastern, parts of Idaho on Mountain, etc.) fall through to the
// most common zone for that prefix. Operators with tenants in
// edge-case regions can override via tenant settings — out of
// scope for this v0.6 slice.

import type { TimeZoneAdapter, TimeZoneInfo } from './interface.ts';

export class NodeTimeZoneAdapter implements TimeZoneAdapter {
  async fromIanaName(name: string): Promise<TimeZoneInfo> {
    return computeInfo(name, new Date());
  }

  async fromUsZip(zip: string): Promise<TimeZoneInfo | null> {
    const ianaName = mapUsZipToIana(zip);
    if (!ianaName) return null;
    return computeInfo(ianaName, new Date());
  }
}

function computeInfo(ianaName: string, now: Date): TimeZoneInfo {
  // Format the current instant in the named zone to derive the local
  // wall-clock time + offset. Intl.DateTimeFormat with a tz produces
  // the components in that zone; we reassemble them as a Date in UTC,
  // then compute the offset from the source.
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaName,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZoneName: 'shortOffset',
  });
  const parts = fmt.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const year = Number.parseInt(get('year'), 10);
  const month = Number.parseInt(get('month'), 10);
  const day = Number.parseInt(get('day'), 10);
  let hour = Number.parseInt(get('hour'), 10);
  if (hour === 24) hour = 0; // Intl emits "24" for midnight in some locales
  const minute = Number.parseInt(get('minute'), 10);
  const second = Number.parseInt(get('second'), 10);
  const tzName = get('timeZoneName');

  // tzName is like "GMT-5" or "GMT+1:30". Parse to minutes east of UTC.
  const utcOffsetMinutes = parseGmtOffset(tzName);

  // nowLocal is the wall clock; we represent it as a UTC Date with the
  // wall-clock components so callers can read y/m/d/h/m/s without
  // doing tz math themselves.
  const nowLocal = new Date(Date.UTC(year, month - 1, day, hour, minute, second));

  const isDst = computeIsDst(ianaName, now);

  return { ianaName, utcOffsetMinutes, nowLocal, isDst };
}

function parseGmtOffset(tzName: string): number {
  // Accepts "GMT", "GMT-5", "GMT+1:30", "UTC", "UTC-04:00".
  const m = /^(?:GMT|UTC)([+-])(\d{1,2})(?::(\d{2}))?$/.exec(tzName);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  const hours = Number.parseInt(m[2] ?? '0', 10);
  const mins = Number.parseInt(m[3] ?? '0', 10);
  return sign * (hours * 60 + mins);
}

function computeIsDst(ianaName: string, now: Date): boolean {
  // Compare current offset to January-1 offset in the same year.
  // If they differ, the zone observes DST and we're in it now.
  const jan1 = new Date(Date.UTC(now.getUTCFullYear(), 0, 1, 12, 0, 0));
  const fmtNow = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaName,
    timeZoneName: 'shortOffset',
  });
  const tzNow =
    fmtNow.formatToParts(now).find((p) => p.type === 'timeZoneName')?.value ?? '';
  const tzJan =
    fmtNow.formatToParts(jan1).find((p) => p.type === 'timeZoneName')?.value ?? '';
  return parseGmtOffset(tzNow) !== parseGmtOffset(tzJan);
}

// Coarse US-ZIP-to-IANA map by 3-digit prefix. Edge counties (Idaho
// panhandle, Indiana Eastern-vs-Central etc.) resolve to the dominant
// zone for the prefix. Tenant override takes precedence in production.
function mapUsZipToIana(zip: string): string | null {
  const m = /^(\d{3})\d{2}/.exec(zip.trim());
  if (!m) return null;
  const prefix = Number.parseInt(m[1] ?? '0', 10);

  // Eastern (UTC-5/-4)
  if (
    (prefix >= 0 && prefix <= 219) ||  // ME, NH, VT, MA, RI, CT, NY, NJ, PA
    (prefix >= 220 && prefix <= 282) || // VA, NC, SC, GA, FL (most)
    (prefix >= 283 && prefix <= 299) || // GA, FL panhandle
    (prefix >= 300 && prefix <= 339) || // GA, FL
    (prefix >= 360 && prefix <= 369) || // AL (Eastern part)
    (prefix >= 400 && prefix <= 427) || // KY (Eastern), TN (East)
    (prefix >= 460 && prefix <= 479)    // IN (most), OH, MI (most)
  ) {
    return 'America/New_York';
  }

  // Central (UTC-6/-5)
  if (
    (prefix >= 350 && prefix <= 359) || // AL (Central)
    (prefix >= 370 && prefix <= 385) || // TN (Central)
    (prefix >= 386 && prefix <= 397) || // MS
    (prefix >= 428 && prefix <= 459) || // KY (Central), TN (West)
    (prefix >= 480 && prefix <= 499) || // MI (UP), WI
    (prefix >= 500 && prefix <= 567) || // IA, MN, MT (East)
    (prefix >= 580 && prefix <= 588) || // ND
    (prefix >= 600 && prefix <= 658) || // IL, MO
    (prefix >= 660 && prefix <= 679) || // KS (Central), MO
    (prefix >= 700 && prefix <= 729) || // LA, AR
    (prefix >= 730 && prefix <= 749) || // OK
    (prefix >= 750 && prefix <= 799) || // TX (most)
    (prefix >= 360 && prefix <= 367)    // some AL
  ) {
    return 'America/Chicago';
  }

  // Mountain (UTC-7/-6, Arizona doesn't observe DST)
  if (prefix >= 850 && prefix <= 865) return 'America/Phoenix'; // AZ — no DST
  if (
    (prefix >= 568 && prefix <= 579) || // SD
    (prefix >= 590 && prefix <= 599) || // MT (West)
    (prefix >= 800 && prefix <= 838) || // CO, WY, ID (East)
    (prefix >= 870 && prefix <= 884) || // NM
    (prefix >= 890 && prefix <= 898)    // NV (most)
  ) {
    return 'America/Denver';
  }

  // Pacific (UTC-8/-7)
  if (
    (prefix >= 900 && prefix <= 961) || // CA
    (prefix >= 970 && prefix <= 989) || // OR, WA
    (prefix >= 832 && prefix <= 838)    // ID (panhandle)
  ) {
    return 'America/Los_Angeles';
  }

  // Alaska (UTC-9/-8)
  if (prefix >= 995 && prefix <= 999) return 'America/Anchorage';

  // Hawaii (UTC-10, no DST)
  if (prefix >= 967 && prefix <= 968) return 'Pacific/Honolulu';

  // Puerto Rico, USVI (Atlantic, no DST)
  if (prefix >= 6 && prefix <= 9) return 'America/Puerto_Rico';

  return null;
}
