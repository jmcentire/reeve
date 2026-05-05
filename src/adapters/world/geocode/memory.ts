// Memory geocode adapter. Tests inject (address → result) mappings
// so address-dependent assertions are deterministic.

import type { GeocodeAdapter, GeocodeResult } from './interface.js';

export class MemoryGeocodeAdapter implements GeocodeAdapter {
  readonly #data = new Map<string, GeocodeResult>();

  __set(address: string, result: GeocodeResult): void {
    this.#data.set(address.toLowerCase(), result);
  }

  __reset(): void {
    this.#data.clear();
  }

  async geocode(address: string): Promise<GeocodeResult | null> {
    return this.#data.get(address.toLowerCase()) ?? null;
  }
}
