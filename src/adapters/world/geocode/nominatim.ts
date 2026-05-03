// Nominatim adapter (OpenStreetMap public geocoder). Free, no API
// key, public-domain data. Usage policy:
//   - max 1 request/second per consumer (we self-throttle)
//   - identifying User-Agent required
//   - attribution required for displayed results
//   - no bulk geocoding (use a paid provider for that)
//
// We comply by self-throttling at module level (last-call timestamp +
// sleep-until-1s-elapsed before each request). For tenant-scale
// usage where one tenant might exceed 1 req/s during a busy hour, a
// follow-up swap to GoogleMapsAdapter (interface stays stable) is
// the path; the receptionist + scheduler don't change.

import { logger } from '../../../observability/logger.js';
import type { GeocodeAdapter, GeocodeResult } from './interface.ts';

const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org';
const USER_AGENT = 'ReeveBot/1.0 (https://reeve.tools; hello@reeve.tools)';
const MIN_INTERVAL_MS = 1100; // small buffer over 1 req/s policy

interface NominatimRow {
  readonly lat: string;
  readonly lon: string;
  readonly display_name: string;
  readonly importance?: number;
  readonly address?: {
    readonly country_code?: string;
    readonly state?: string;
    readonly state_code?: string;
    readonly postcode?: string;
  };
}

export class NominatimGeocodeAdapter implements GeocodeAdapter {
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  static #lastRequestAt = 0;

  constructor(args: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
    this.#fetchImpl = args.fetchImpl ?? fetch;
    this.#timeoutMs = args.timeoutMs ?? 5_000;
  }

  async geocode(address: string): Promise<GeocodeResult | null> {
    await this.#throttle();
    const url = new URL(`${NOMINATIM_BASE}/search`);
    url.searchParams.set('q', address);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    url.searchParams.set('addressdetails', '1');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetchImpl(url.toString(), {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        logger.warn(
          { status: response.status, address: address.slice(0, 80) },
          'nominatim non-2xx',
        );
        return null;
      }
      const rows = (await response.json()) as readonly NominatimRow[];
      const row = rows[0];
      if (!row) return null;

      const countryCode = row.address?.country_code?.toUpperCase() ?? '';
      const stateCode = row.address?.state_code?.toUpperCase();
      const subdivision =
        countryCode && stateCode ? `${countryCode}-${stateCode}` : undefined;

      return {
        inputAddress: address,
        normalizedAddress: row.display_name,
        latitude: Number.parseFloat(row.lat),
        longitude: Number.parseFloat(row.lon),
        countryCode,
        ...(subdivision ? { subdivision } : {}),
        ...(row.address?.postcode ? { postalCode: row.address.postcode } : {}),
        confidence: row.importance ?? 0.5,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ address: address.slice(0, 80), err: msg }, 'nominatim fetch failed');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async #throttle(): Promise<void> {
    const now = Date.now();
    const sinceLast = now - NominatimGeocodeAdapter.#lastRequestAt;
    if (sinceLast < MIN_INTERVAL_MS) {
      const wait = MIN_INTERVAL_MS - sinceLast;
      await new Promise((r) => setTimeout(r, wait));
    }
    NominatimGeocodeAdapter.#lastRequestAt = Date.now();
  }
}
