// Public surface of the v0.6 world-context connectors. Importers
// depend on the interface types and the adapter classes; the
// production callers wire the real adapter and tests wire memory.

// Time zones — Node Intl, no API key.
export type { TimeZoneAdapter, TimeZoneInfo } from './timezone/interface.js';
export { NodeTimeZoneAdapter } from './timezone/node.js';
export { MemoryTimeZoneAdapter } from './timezone/memory.js';

// Holidays — Nager.Date free API.
export type {
  HolidaysAdapter,
  HolidayType,
  PublicHoliday,
} from './holidays/interface.js';
export { NagerHolidaysAdapter } from './holidays/nager.js';
export { MemoryHolidaysAdapter } from './holidays/memory.js';

// Weather — NOAA api.weather.gov, US-only, no API key.
export type { WeatherAdapter, WeatherForecast } from './weather/interface.js';
export { NoaaWeatherAdapter } from './weather/noaa.js';
export { MemoryWeatherAdapter } from './weather/memory.js';

// Geocoding — Nominatim/OSM, no API key, 1 req/s policy.
export type { GeocodeAdapter, GeocodeResult } from './geocode/interface.js';
export { NominatimGeocodeAdapter } from './geocode/nominatim.js';
export { MemoryGeocodeAdapter } from './geocode/memory.js';

// B2B enrichment — interface + memory only; production providers
// (Apollo, People Data Labs, Clearbit) require paid keys and ship
// when an operator wires them.
export type {
  CompanyEnrichment,
  EnrichmentAdapter,
  PersonEnrichment,
} from './enrichment/interface.js';
export {
  MemoryEnrichmentAdapter,
  UnconfiguredEnrichmentAdapter,
} from './enrichment/memory.js';
