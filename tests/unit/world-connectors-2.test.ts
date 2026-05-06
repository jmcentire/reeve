// Unit tests for the second batch of v0.6 world-context connectors:
// weather (NOAA), geocode (Nominatim), enrichment (memory + stub).

import { describe, expect, it } from 'vitest';
import {
  MemoryEnrichmentAdapter,
  MemoryGeocodeAdapter,
  MemoryWeatherAdapter,
  NoaaWeatherAdapter,
  NominatimGeocodeAdapter,
  type PersonEnrichment,
  UnconfiguredEnrichmentAdapter,
  type WeatherForecast,
} from '../../src/adapters/world/index.ts';

describe('NoaaWeatherAdapter (stub-fetch)', () => {
  // Helper to assemble a NOAA-shaped two-step response.
  function stubNoaa(args: {
    forecastPeriods: ReadonlyArray<{
      isDaytime: boolean;
      startTime: string;
      temperature: number;
      shortForecast: string;
      pop: number | null;
    }>;
    alerts?: ReadonlyArray<{
      event: string;
      severity: string;
      headline: string;
      effective: string;
      expires: string;
    }>;
  }): typeof fetch {
    return async (url) => {
      const u = url.toString();
      if (u.includes('/points/')) {
        return new Response(
          JSON.stringify({
            properties: {
              forecast: 'https://api.weather.gov/gridpoints/X/1,1/forecast',
              forecastGridData: 'https://api.weather.gov/gridpoints/X/1,1',
              relativeLocation: { properties: { state: 'NY' } },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/geo+json' } },
        );
      }
      if (u.includes('/forecast')) {
        return new Response(
          JSON.stringify({
            properties: {
              periods: args.forecastPeriods.map((p, i) => ({
                number: i + 1,
                name: p.isDaytime ? 'Today' : 'Tonight',
                startTime: p.startTime,
                endTime: p.startTime,
                isDaytime: p.isDaytime,
                temperature: p.temperature,
                temperatureUnit: 'F',
                probabilityOfPrecipitation: { value: p.pop },
                shortForecast: p.shortForecast,
                detailedForecast: p.shortForecast,
              })),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/geo+json' } },
        );
      }
      if (u.includes('/alerts/active')) {
        return new Response(
          JSON.stringify({
            features: (args.alerts ?? []).map((a) => ({ properties: a })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/geo+json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };
  }

  it('returns parsed forecast on a clear-day query', async () => {
    const adapter = new NoaaWeatherAdapter({
      fetchImpl: stubNoaa({
        forecastPeriods: [
          {
            isDaytime: true,
            startTime: '2026-05-04T08:00:00-04:00',
            temperature: 72,
            shortForecast: 'Sunny',
            pop: 5,
          },
          {
            isDaytime: false,
            startTime: '2026-05-04T20:00:00-04:00',
            temperature: 55,
            shortForecast: 'Clear',
            pop: 0,
          },
        ],
      }),
    });
    const f = await adapter.forecastForDate({
      latitude: 40.7128,
      longitude: -74.006,
      date: '2026-05-04',
    });
    expect(f).not.toBeNull();
    expect(f?.highF).toBe(72);
    expect(f?.lowF).toBe(55);
    expect(f?.precipitationProbability).toBeCloseTo(0.05);
    expect(f?.summary).toBe('Sunny');
    expect(f?.severeWeatherAlert).toBe(false);
  });

  it('flags severeWeatherAlert when an active warning matches the date', async () => {
    const adapter = new NoaaWeatherAdapter({
      fetchImpl: stubNoaa({
        forecastPeriods: [
          {
            isDaytime: true,
            startTime: '2026-07-15T08:00:00-04:00',
            temperature: 95,
            shortForecast: 'Thunderstorms',
            pop: 90,
          },
        ],
        alerts: [
          {
            event: 'Severe Thunderstorm Warning',
            severity: 'Severe',
            headline: 'Severe Thunderstorm Warning until 5pm EDT',
            effective: '2026-07-15T13:00:00-04:00',
            expires: '2026-07-15T17:00:00-04:00',
          },
        ],
      }),
    });
    const f = await adapter.forecastForDate({
      latitude: 40.7128,
      longitude: -74.006,
      date: '2026-07-15',
    });
    expect(f?.severeWeatherAlert).toBe(true);
    expect(f?.alertHeadline).toContain('Severe Thunderstorm');
    expect(f?.precipitationProbability).toBe(0.9);
  });

  it('returns null when /points returns 404 (out of NOAA coverage)', async () => {
    const adapter = new NoaaWeatherAdapter({
      fetchImpl: async () => new Response('out of coverage', { status: 404 }),
    });
    const f = await adapter.forecastForDate({ latitude: 0, longitude: 0, date: '2026-05-04' });
    expect(f).toBeNull();
  });
});

describe('MemoryWeatherAdapter', () => {
  it('returns the registered forecast', async () => {
    const adapter = new MemoryWeatherAdapter();
    const forecast: WeatherForecast = {
      date: '2026-05-04',
      highF: 70,
      lowF: 50,
      precipitationProbability: 0.7,
      summary: 'Light rain',
      severeWeatherAlert: false,
    };
    adapter.__set({ latitude: 40.7128, longitude: -74.006, forecast });
    const r = await adapter.forecastForDate({
      latitude: 40.7128,
      longitude: -74.006,
      date: '2026-05-04',
    });
    expect(r?.summary).toBe('Light rain');
  });

  it('returns null for unregistered (lat, lng, date)', async () => {
    const adapter = new MemoryWeatherAdapter();
    const r = await adapter.forecastForDate({ latitude: 0, longitude: 0, date: '2026-05-04' });
    expect(r).toBeNull();
  });
});

describe('NominatimGeocodeAdapter (stub-fetch)', () => {
  it('parses a Nominatim hit into GeocodeResult', async () => {
    const stubFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          {
            lat: '42.3554',
            lon: '-71.0641',
            display_name: 'Boston, Suffolk County, Massachusetts, United States',
            importance: 0.78,
            address: {
              country_code: 'us',
              state: 'Massachusetts',
              state_code: 'MA',
              postcode: '02108',
            },
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const adapter = new NominatimGeocodeAdapter({ fetchImpl: stubFetch });
    const r = await adapter.geocode('Boston, MA');
    expect(r?.latitude).toBeCloseTo(42.3554);
    expect(r?.longitude).toBeCloseTo(-71.0641);
    expect(r?.countryCode).toBe('US');
    expect(r?.subdivision).toBe('US-MA');
    expect(r?.postalCode).toBe('02108');
    expect(r?.confidence).toBeCloseTo(0.78);
  });

  it('returns null when no match', async () => {
    const stubFetch: typeof fetch = async () =>
      new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    const adapter = new NominatimGeocodeAdapter({ fetchImpl: stubFetch });
    const r = await adapter.geocode('Atlantis');
    expect(r).toBeNull();
  });

  it('returns null on non-2xx', async () => {
    const stubFetch: typeof fetch = async () => new Response('rate limited', { status: 429 });
    const adapter = new NominatimGeocodeAdapter({ fetchImpl: stubFetch });
    const r = await adapter.geocode('test');
    expect(r).toBeNull();
  });
});

describe('MemoryGeocodeAdapter', () => {
  it('round-trips a registered (address, result)', async () => {
    const adapter = new MemoryGeocodeAdapter();
    adapter.__set('1428 Elm Street', {
      inputAddress: '1428 Elm Street',
      normalizedAddress: '1428 Elm Street, Springwood',
      latitude: 39.5,
      longitude: -77.5,
      countryCode: 'US',
      confidence: 0.9,
    });
    const r = await adapter.geocode('1428 Elm Street');
    expect(r?.latitude).toBe(39.5);
  });

  it('case-insensitive address lookup', async () => {
    const adapter = new MemoryGeocodeAdapter();
    adapter.__set('123 main st', {
      inputAddress: '123 main st',
      normalizedAddress: '123 Main St',
      latitude: 0,
      longitude: 0,
      countryCode: 'US',
      confidence: 1,
    });
    const r = await adapter.geocode('123 MAIN ST');
    expect(r).not.toBeNull();
  });
});

describe('MemoryEnrichmentAdapter', () => {
  const person: PersonEnrichment = {
    inputEmail: 'jane@acme.com',
    fullName: 'Jane Doe',
    firstName: 'Jane',
    lastName: 'Doe',
    title: 'VP of Operations',
    seniority: 'vp',
    company: {
      name: 'Acme Corp',
      domain: 'acme.com',
      industry: 'Manufacturing',
      employeeCountRange: '201-500',
    },
    source: 'memory',
    fetchedAt: new Date('2026-05-03T00:00:00Z'),
    confidence: 0.9,
  };

  it('round-trips by email', async () => {
    const adapter = new MemoryEnrichmentAdapter();
    adapter.__setPersonByEmail('jane@acme.com', person);
    const r = await adapter.byEmail('jane@acme.com');
    expect(r?.title).toBe('VP of Operations');
    expect(r?.company?.name).toBe('Acme Corp');
  });

  it('round-trips by phone', async () => {
    const adapter = new MemoryEnrichmentAdapter();
    adapter.__setPersonByPhone('+15551234567', person);
    const r = await adapter.byPhone('+15551234567');
    expect(r).not.toBeNull();
  });

  it('round-trips by domain', async () => {
    const adapter = new MemoryEnrichmentAdapter();
    adapter.__setCompanyByDomain('acme.com', {
      name: 'Acme Corp',
      domain: 'acme.com',
      industry: 'Manufacturing',
    });
    const r = await adapter.byDomain('ACME.COM');
    expect(r?.industry).toBe('Manufacturing');
  });

  it('returns null on miss', async () => {
    const adapter = new MemoryEnrichmentAdapter();
    expect(await adapter.byEmail('miss@example.com')).toBeNull();
  });
});

describe('UnconfiguredEnrichmentAdapter', () => {
  it('returns null on every lookup', async () => {
    const adapter = new UnconfiguredEnrichmentAdapter();
    expect(await adapter.byEmail('jane@acme.com')).toBeNull();
    expect(await adapter.byPhone('+15551234567')).toBeNull();
    expect(await adapter.byDomain('acme.com')).toBeNull();
  });
});
