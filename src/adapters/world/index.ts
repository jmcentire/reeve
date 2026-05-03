// Public surface of the v0.6 world-context connectors. Importers
// depend on the interface types and the adapter classes; the
// production callers wire the real adapter and tests wire memory.

// Time zones — Node Intl, no API key.
export type { TimeZoneAdapter, TimeZoneInfo } from './timezone/interface.ts';
export { NodeTimeZoneAdapter } from './timezone/node.ts';
export { MemoryTimeZoneAdapter } from './timezone/memory.ts';

// Holidays — Nager.Date free API.
export type {
  HolidaysAdapter,
  HolidayType,
  PublicHoliday,
} from './holidays/interface.ts';
export { NagerHolidaysAdapter } from './holidays/nager.ts';
export { MemoryHolidaysAdapter } from './holidays/memory.ts';

// Weather — NOAA api.weather.gov, US-only, no API key.
export type { WeatherAdapter, WeatherForecast } from './weather/interface.ts';
export { NoaaWeatherAdapter } from './weather/noaa.ts';
export { MemoryWeatherAdapter } from './weather/memory.ts';

// Geocoding — Nominatim/OSM, no API key, 1 req/s policy.
export type { GeocodeAdapter, GeocodeResult } from './geocode/interface.ts';
export { NominatimGeocodeAdapter } from './geocode/nominatim.ts';
export { MemoryGeocodeAdapter } from './geocode/memory.ts';

// B2B enrichment — interface + memory only; production providers
// (Apollo, People Data Labs, Clearbit) require paid keys and ship
// when an operator wires them.
export type {
  CompanyEnrichment,
  EnrichmentAdapter,
  PersonEnrichment,
} from './enrichment/interface.ts';
export {
  MemoryEnrichmentAdapter,
  UnconfiguredEnrichmentAdapter,
} from './enrichment/memory.ts';
