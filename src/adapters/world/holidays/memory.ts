// Memory holidays adapter. Tests inject a fixed set of holidays
// per (country, year) so holiday-dependent assertions are
// deterministic and don't hit the live Nager.Date API.

import type { HolidaysAdapter, PublicHoliday } from './interface.js';

export class MemoryHolidaysAdapter implements HolidaysAdapter {
  readonly #data = new Map<string, readonly PublicHoliday[]>();

  // Test setup: register a fixed list for a (country, year).
  __set(args: { country: string; year: number; holidays: readonly PublicHoliday[] }): void {
    this.#data.set(`${args.country.toUpperCase()}:${args.year}`, args.holidays);
  }

  __reset(): void {
    this.#data.clear();
  }

  async forYear(args: { country: string; year: number }): Promise<readonly PublicHoliday[]> {
    return this.#data.get(`${args.country.toUpperCase()}:${args.year}`) ?? [];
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
