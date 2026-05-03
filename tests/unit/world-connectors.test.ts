// Unit tests for the v0.6 world-context connectors. Production
// adapters (Node + Nager) get smoke-tested; memory adapters get
// behavior-verified for the test contract callers depend on.

import { describe, expect, it } from 'vitest';
import {
  MemoryHolidaysAdapter,
  MemoryTimeZoneAdapter,
  NagerHolidaysAdapter,
  NodeTimeZoneAdapter,
  type PublicHoliday,
} from '../../src/adapters/world/index.ts';

describe('NodeTimeZoneAdapter', () => {
  const adapter = new NodeTimeZoneAdapter();

  it('resolves America/New_York to a real offset', async () => {
    const info = await adapter.fromIanaName('America/New_York');
    expect(info.ianaName).toBe('America/New_York');
    // NY is UTC-5 (EST) or UTC-4 (EDT). Either is acceptable.
    expect([-300, -240]).toContain(info.utcOffsetMinutes);
    expect(info.nowLocal).toBeInstanceOf(Date);
  });

  it('resolves America/Phoenix and reports no DST', async () => {
    const info = await adapter.fromIanaName('America/Phoenix');
    expect(info.ianaName).toBe('America/Phoenix');
    expect(info.utcOffsetMinutes).toBe(-420); // always UTC-7, no DST
    expect(info.isDst).toBe(false);
  });

  it('maps a NY ZIP to America/New_York', async () => {
    const info = await adapter.fromUsZip('10001');
    expect(info?.ianaName).toBe('America/New_York');
  });

  it('maps a CA ZIP to America/Los_Angeles', async () => {
    const info = await adapter.fromUsZip('90210');
    expect(info?.ianaName).toBe('America/Los_Angeles');
  });

  it('maps an Arizona ZIP to America/Phoenix (no-DST)', async () => {
    const info = await adapter.fromUsZip('85001');
    expect(info?.ianaName).toBe('America/Phoenix');
  });

  it('maps an OK ZIP to America/Chicago', async () => {
    const info = await adapter.fromUsZip('73001');
    expect(info?.ianaName).toBe('America/Chicago');
  });

  it('returns null for malformed ZIP', async () => {
    const info = await adapter.fromUsZip('not-a-zip');
    expect(info).toBeNull();
  });
});

describe('MemoryTimeZoneAdapter', () => {
  it('returns the configured fixed time and offset', async () => {
    const fixedNow = new Date('2026-07-04T18:00:00Z');
    const adapter = new MemoryTimeZoneAdapter({
      fixedNowLocal: fixedNow,
      fixedOffsetMinutes: -240,
      fixedIsDst: true,
    });
    const info = await adapter.fromIanaName('America/New_York');
    expect(info.nowLocal).toEqual(fixedNow);
    expect(info.utcOffsetMinutes).toBe(-240);
    expect(info.isDst).toBe(true);
  });

  it('resolves a configured ZIP map', async () => {
    const adapter = new MemoryTimeZoneAdapter({
      zipMap: new Map([['12345', 'America/Denver']]),
    });
    const info = await adapter.fromUsZip('12345');
    expect(info?.ianaName).toBe('America/Denver');
  });

  it('falls back to default IANA when ZIP is unknown', async () => {
    const adapter = new MemoryTimeZoneAdapter({ defaultIana: 'America/Chicago' });
    const info = await adapter.fromUsZip('99999');
    expect(info?.ianaName).toBe('America/Chicago');
  });

  it('returns null when no ZIP map and no default', async () => {
    const adapter = new MemoryTimeZoneAdapter({});
    const info = await adapter.fromUsZip('99999');
    expect(info).toBeNull();
  });
});

describe('MemoryHolidaysAdapter', () => {
  const xmas: PublicHoliday = {
    date: '2026-12-25',
    localName: 'Christmas Day',
    englishName: 'Christmas Day',
    countryCode: 'US',
    fixed: true,
    global: true,
    types: ['Public'],
  };
  const patriots: PublicHoliday = {
    date: '2026-04-20',
    localName: "Patriots' Day",
    englishName: "Patriots' Day",
    countryCode: 'US',
    fixed: false,
    global: false,
    counties: ['US-MA', 'US-ME'],
    types: ['Public'],
  };

  it('returns registered holidays for the year', async () => {
    const a = new MemoryHolidaysAdapter();
    a.__set({ country: 'US', year: 2026, holidays: [xmas, patriots] });
    const list = await a.forYear({ country: 'US', year: 2026 });
    expect(list).toHaveLength(2);
  });

  it('isHoliday matches a global holiday by date', async () => {
    const a = new MemoryHolidaysAdapter();
    a.__set({ country: 'US', year: 2026, holidays: [xmas] });
    const r = await a.isHoliday({ country: 'US', date: '2026-12-25' });
    expect(r?.englishName).toBe('Christmas Day');
  });

  it('isHoliday on a global holiday ignores subdivision', async () => {
    const a = new MemoryHolidaysAdapter();
    a.__set({ country: 'US', year: 2026, holidays: [xmas] });
    const r = await a.isHoliday({ country: 'US', date: '2026-12-25', subdivision: 'US-CA' });
    expect(r).not.toBeNull();
  });

  it('isHoliday on a non-global holiday requires matching subdivision', async () => {
    const a = new MemoryHolidaysAdapter();
    a.__set({ country: 'US', year: 2026, holidays: [patriots] });
    const matched = await a.isHoliday({
      country: 'US',
      date: '2026-04-20',
      subdivision: 'US-MA',
    });
    const unmatched = await a.isHoliday({
      country: 'US',
      date: '2026-04-20',
      subdivision: 'US-CA',
    });
    expect(matched?.englishName).toBe("Patriots' Day");
    expect(unmatched).toBeNull();
  });

  it('returns null when date is not a holiday', async () => {
    const a = new MemoryHolidaysAdapter();
    a.__set({ country: 'US', year: 2026, holidays: [xmas] });
    const r = await a.isHoliday({ country: 'US', date: '2026-07-04' });
    expect(r).toBeNull();
  });

  it('returns null for malformed date', async () => {
    const a = new MemoryHolidaysAdapter();
    const r = await a.isHoliday({ country: 'US', date: 'bad' });
    expect(r).toBeNull();
  });
});

describe('NagerHolidaysAdapter (stub-fetch)', () => {
  it('returns parsed holidays on a 200 response', async () => {
    const stubFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          {
            date: '2026-01-01',
            localName: "New Year's Day",
            name: "New Year's Day",
            countryCode: 'US',
            fixed: true,
            global: true,
            counties: null,
            launchYear: null,
            types: ['Public'],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const adapter = new NagerHolidaysAdapter({ fetchImpl: stubFetch });
    const list = await adapter.forYear({ country: 'US', year: 2026 });
    expect(list).toHaveLength(1);
    expect(list[0]?.englishName).toBe("New Year's Day");
    expect(list[0]?.global).toBe(true);
  });

  it('returns empty array on a non-2xx response', async () => {
    const stubFetch: typeof fetch = async () =>
      new Response('not found', { status: 404 });
    const adapter = new NagerHolidaysAdapter({ fetchImpl: stubFetch });
    const list = await adapter.forYear({ country: 'XX', year: 2026 });
    expect(list).toEqual([]);
  });

  it('caches per (country, year) — second call does not refetch', async () => {
    let calls = 0;
    const stubFetch: typeof fetch = async () => {
      calls += 1;
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const adapter = new NagerHolidaysAdapter({ fetchImpl: stubFetch });
    await adapter.forYear({ country: 'US', year: 2026 });
    await adapter.forYear({ country: 'US', year: 2026 });
    expect(calls).toBe(1);
  });
});
