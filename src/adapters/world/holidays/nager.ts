// Nager.Date adapter. Free public-domain holiday API; no key, no
// rate limit beyond reasonable use. We cache per (country, year)
// in-process for the life of the runtime since holidays don't
// change mid-year. A more robust impl would persist to Redis or a
// shared cache; for v0.6 the in-memory cache is sufficient.

import { logger } from '../../../observability/logger.js';
import type { HolidayType, HolidaysAdapter, PublicHoliday } from './interface.js';

const NAGER_BASE_URL = 'https://date.nager.at/api/v3';

interface NagerHolidayRow {
  readonly date: string;
  readonly localName: string;
  readonly name: string;
  readonly countryCode: string;
  readonly fixed: boolean;
  readonly global: boolean;
  readonly counties?: readonly string[] | null;
  readonly launchYear?: number | null;
  readonly types: readonly string[];
}

export class NagerHolidaysAdapter implements HolidaysAdapter {
  readonly #cache = new Map<string, readonly PublicHoliday[]>();
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;

  constructor(args: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}) {
    this.#fetchImpl = args.fetchImpl ?? fetch;
    this.#timeoutMs = args.timeoutMs ?? 5_000;
  }

  async forYear(args: { country: string; year: number }): Promise<readonly PublicHoliday[]> {
    const key = `${args.country.toUpperCase()}:${args.year}`;
    const cached = this.#cache.get(key);
    if (cached) return cached;

    const url = `${NAGER_BASE_URL}/PublicHolidays/${args.year}/${args.country.toUpperCase()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetchImpl(url, { signal: controller.signal });
      if (!response.ok) {
        logger.warn(
          { country: args.country, year: args.year, status: response.status },
          'nager holidays request non-2xx',
        );
        return [];
      }
      const rows = (await response.json()) as readonly NagerHolidayRow[];
      const parsed = rows.map(rowToPublicHoliday);
      this.#cache.set(key, parsed);
      return parsed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        { country: args.country, year: args.year, err: msg },
        'nager holidays fetch failed',
      );
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async isHoliday(args: {
    country: string;
    date: string;
    subdivision?: string;
  }): Promise<PublicHoliday | null> {
    const year = Number.parseInt(args.date.slice(0, 4), 10);
    if (!Number.isFinite(year)) return null;
    const all = await this.forYear({ country: args.country, year });
    return (
      all.find((h) => {
        if (h.date !== args.date) return false;
        if (h.global) return true;
        if (!args.subdivision) return false;
        return h.counties?.includes(args.subdivision) ?? false;
      }) ?? null
    );
  }
}

function rowToPublicHoliday(row: NagerHolidayRow): PublicHoliday {
  return {
    date: row.date,
    localName: row.localName,
    englishName: row.name,
    countryCode: row.countryCode,
    fixed: row.fixed,
    global: row.global,
    ...(row.counties ? { counties: row.counties } : {}),
    types: row.types.filter(isHolidayType),
  };
}

function isHolidayType(t: string): t is HolidayType {
  return (
    t === 'Public' ||
    t === 'Bank' ||
    t === 'School' ||
    t === 'Authorities' ||
    t === 'Optional' ||
    t === 'Observance'
  );
}
