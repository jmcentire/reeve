// Memory timezone adapter. Tests inject a fixed (ianaName, nowLocal)
// pair so timezone-dependent assertions are deterministic.

import type { TimeZoneAdapter, TimeZoneInfo } from './interface.js';

interface MemoryConfig {
  readonly defaultIana?: string;
  readonly fixedNowLocal?: Date;
  readonly fixedOffsetMinutes?: number;
  readonly fixedIsDst?: boolean;
  readonly zipMap?: ReadonlyMap<string, string>;
}

export class MemoryTimeZoneAdapter implements TimeZoneAdapter {
  readonly #cfg: MemoryConfig;

  constructor(cfg: MemoryConfig = {}) {
    this.#cfg = cfg;
  }

  async fromIanaName(name: string): Promise<TimeZoneInfo> {
    return this.#info(name);
  }

  async fromUsZip(zip: string): Promise<TimeZoneInfo | null> {
    const ianaName =
      this.#cfg.zipMap?.get(zip) ?? this.#cfg.defaultIana ?? null;
    if (!ianaName) return null;
    return this.#info(ianaName);
  }

  #info(ianaName: string): TimeZoneInfo {
    return {
      ianaName,
      utcOffsetMinutes: this.#cfg.fixedOffsetMinutes ?? -300, // default America/New_York winter
      nowLocal: this.#cfg.fixedNowLocal ?? new Date('2026-05-03T14:00:00Z'),
      isDst: this.#cfg.fixedIsDst ?? false,
    };
  }
}
