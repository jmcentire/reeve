// Address geocoding. Used by the receptionist (does the customer's
// address geocode? if not, flag for operator-confirmation), by the
// scheduler (route-cluster math for mobile verticals), and by the
// hypervisor's TCPA quiet-hours gate (use local time at the customer
// address, not just the tenant timezone).
//
// Production adapter: Nominatim (OpenStreetMap), free, no key,
// usage policy applies (max 1 req/sec, attribution required, no
// bulk geocoding). Memory implementation for tests. When usage
// outgrows Nominatim's policy, swap to Google Maps Platform via a
// GoogleMapsAdapter — interface stays stable.

export interface GeocodeResult {
  // Original input address.
  readonly inputAddress: string;
  // Normalized display address (Nominatim's `display_name`).
  readonly normalizedAddress: string;
  readonly latitude: number;
  readonly longitude: number;
  // ISO 3166-1 alpha-2 country code.
  readonly countryCode: string;
  // ISO 3166-2 subdivision code (e.g. 'US-MA') when available.
  readonly subdivision?: string;
  readonly postalCode?: string;
  // Confidence score 0–1 normalized from the underlying provider.
  readonly confidence: number;
}

export interface GeocodeAdapter {
  // Resolve a free-text address to a single best-match result, or
  // null when no result is found. Callers that need disambiguation
  // (pick-from-list UX) need a separate method we'll add when a
  // vertical asks for it.
  geocode(address: string): Promise<GeocodeResult | null>;
}
