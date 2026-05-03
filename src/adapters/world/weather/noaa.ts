// NOAA api.weather.gov adapter. Free, no key, US-only, public-domain
// data. The two-step protocol: GET /points/{lat,lng} returns metadata
// including a `forecast` URL and a `forecastGridData` URL; GET the
// forecast URL returns 7-day periods (day + night).
//
// Severe-weather alerts come from the separate /alerts/active query
// scoped to the same lat/lng. We combine both into the WeatherForecast
// shape callers depend on.
//
// User-Agent header is required by NOAA per their usage policy.
// Reeve identifies itself as "ReeveBot/1.0 (https://reeve.tools;
// hello@reeve.tools)".

import { logger } from '../../../observability/logger.js';
import type { WeatherAdapter, WeatherForecast } from './interface.ts';

const NOAA_BASE = 'https://api.weather.gov';
const USER_AGENT = 'ReeveBot/1.0 (https://reeve.tools; hello@reeve.tools)';

interface PointsResponse {
  readonly properties: {
    readonly forecast: string;
    readonly forecastGridData: string;
    readonly relativeLocation?: {
      readonly properties?: {
        readonly state?: string;
      };
    };
  };
}

interface ForecastResponse {
  readonly properties: {
    readonly periods: readonly ForecastPeriod[];
  };
}

interface ForecastPeriod {
  readonly number: number;
  readonly name: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly isDaytime: boolean;
  readonly temperature: number;
  readonly temperatureUnit: 'F' | 'C';
  readonly probabilityOfPrecipitation?: { readonly value: number | null };
  readonly shortForecast: string;
  readonly detailedForecast: string;
}

interface AlertsResponse {
  readonly features: readonly {
    readonly properties: {
      readonly event: string;
      readonly severity: string;
      readonly headline: string;
      readonly effective: string;
      readonly expires: string;
    };
  }[];
}

const SEVERE_EVENTS = new Set([
  'Severe Thunderstorm Warning',
  'Severe Thunderstorm Watch',
  'Tornado Warning',
  'Tornado Watch',
  'Winter Storm Warning',
  'Winter Storm Watch',
  'Blizzard Warning',
  'Hurricane Warning',
  'Hurricane Watch',
  'Tropical Storm Warning',
  'High Wind Warning',
  'High Wind Watch',
  'Excessive Heat Warning',
  'Excessive Heat Watch',
  'Extreme Cold Warning',
  'Extreme Cold Watch',
  'Wind Chill Warning',
  'Flash Flood Warning',
]);

export class NoaaWeatherAdapter implements WeatherAdapter {
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;

  constructor(args: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
    this.#fetchImpl = args.fetchImpl ?? fetch;
    this.#timeoutMs = args.timeoutMs ?? 5_000;
  }

  async forecastForDate(args: {
    latitude: number;
    longitude: number;
    date: string;
  }): Promise<WeatherForecast | null> {
    const points = await this.#getPoints(args.latitude, args.longitude);
    if (!points) return null;

    const forecast = await this.#getForecast(points.properties.forecast);
    if (!forecast) return null;

    const { dayPeriod, nightPeriod } = pickPeriodsForDate(
      forecast.properties.periods,
      args.date,
    );
    if (!dayPeriod && !nightPeriod) return null;

    const alerts = await this.#getAlerts(args.latitude, args.longitude, args.date);
    const severeAlert = alerts.find((a) => SEVERE_EVENTS.has(a.event));

    const highF = dayPeriod ? toFahrenheit(dayPeriod) : nightPeriod ? toFahrenheit(nightPeriod) : 0;
    const lowF = nightPeriod ? toFahrenheit(nightPeriod) : dayPeriod ? toFahrenheit(dayPeriod) : 0;
    const popDay = dayPeriod?.probabilityOfPrecipitation?.value ?? 0;
    const popNight = nightPeriod?.probabilityOfPrecipitation?.value ?? 0;
    const precipitationProbability = Math.max(popDay, popNight) / 100;

    return {
      date: args.date,
      highF,
      lowF,
      precipitationProbability,
      summary: dayPeriod?.shortForecast ?? nightPeriod?.shortForecast ?? '',
      severeWeatherAlert: severeAlert !== undefined,
      ...(severeAlert ? { alertHeadline: severeAlert.headline } : {}),
    };
  }

  async #getPoints(lat: number, lng: number): Promise<PointsResponse | null> {
    return this.#fetchJson<PointsResponse>(`${NOAA_BASE}/points/${lat.toFixed(4)},${lng.toFixed(4)}`);
  }

  async #getForecast(url: string): Promise<ForecastResponse | null> {
    return this.#fetchJson<ForecastResponse>(url);
  }

  async #getAlerts(
    lat: number,
    lng: number,
    date: string,
  ): Promise<readonly AlertEvent[]> {
    const url = `${NOAA_BASE}/alerts/active?point=${lat.toFixed(4)},${lng.toFixed(4)}`;
    const data = await this.#fetchJson<AlertsResponse>(url);
    if (!data) return [];
    return data.features
      .filter((f) => {
        // Alert is in effect on the requested date if its window
        // overlaps the date.
        const eff = new Date(f.properties.effective).toISOString().slice(0, 10);
        const exp = new Date(f.properties.expires).toISOString().slice(0, 10);
        return date >= eff && date <= exp;
      })
      .map((f) => ({
        event: f.properties.event,
        severity: f.properties.severity,
        headline: f.properties.headline,
      }));
  }

  async #fetchJson<T>(url: string): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/geo+json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        logger.warn({ url, status: response.status }, 'noaa request non-2xx');
        return null;
      }
      return (await response.json()) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ url, err: msg }, 'noaa request failed');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

interface AlertEvent {
  readonly event: string;
  readonly severity: string;
  readonly headline: string;
}

function toFahrenheit(period: ForecastPeriod): number {
  if (period.temperatureUnit === 'F') return period.temperature;
  // Celsius -> F
  return Math.round((period.temperature * 9) / 5 + 32);
}

function pickPeriodsForDate(
  periods: readonly ForecastPeriod[],
  date: string,
): { dayPeriod: ForecastPeriod | null; nightPeriod: ForecastPeriod | null } {
  // NOAA's startTime is local-with-offset (e.g. '2026-05-04T08:00:00-04:00').
  // The first 10 chars are the local wall date; using that directly avoids
  // a UTC round-trip that would shift evening periods to the next day.
  let dayPeriod: ForecastPeriod | null = null;
  let nightPeriod: ForecastPeriod | null = null;
  for (const p of periods) {
    const start = p.startTime.slice(0, 10);
    if (start !== date) continue;
    if (p.isDaytime && !dayPeriod) dayPeriod = p;
    if (!p.isDaytime && !nightPeriod) nightPeriod = p;
  }
  return { dayPeriod, nightPeriod };
}
