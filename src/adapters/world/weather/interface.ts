// Weather forecast lookup. Used by the painting / pest-control /
// mobile-detailing / landscaping / mobile-grooming / roofing
// vertical gates — every vertical that schedules outdoor work
// needs to know whether the forecast supports the booking.
//
// US-only in v0 via NOAA api.weather.gov (free, no API key).
// International tenants need OpenWeather (free tier, paid key).
// Memory implementation for tests.
//
// The interface is intentionally narrow: callers ask "what does
// the forecast say at this lat/lng on this date?" and get back a
// summary they can use for go/no-go scheduling decisions. We do
// not surface raw forecast hour-by-hour — verticals don't need it
// and parsing variability is the source of bugs.

export interface WeatherForecast {
  // Date the forecast covers, ISO YYYY-MM-DD.
  readonly date: string;
  // High/low temperature in Fahrenheit (NOAA default; we don't
  // localize to Celsius until we have an international tenant).
  readonly highF: number;
  readonly lowF: number;
  // Probability of precipitation 0–1.
  readonly precipitationProbability: number;
  // Short text summary, e.g. "Sunny", "Light rain", "Thunderstorms".
  readonly summary: string;
  // True when NOAA emits a Severe Thunderstorm / Tornado / Winter
  // Storm / Hurricane / High Wind / Excessive Heat / Extreme Cold
  // alert for the location on this date. Verticals use this as a
  // hard no-go signal (don't book a paint job if a severe storm
  // alert is active).
  readonly severeWeatherAlert: boolean;
  // Free-form alert headline when severeWeatherAlert is true.
  readonly alertHeadline?: string;
}

export interface WeatherAdapter {
  // Forecast for a US lat/lng on a specific date. Returns null when
  // the location is outside NOAA coverage (international, ocean) or
  // the date is outside the forecast horizon (typically 7 days).
  forecastForDate(args: {
    latitude: number;
    longitude: number;
    date: string;
  }): Promise<WeatherForecast | null>;
}
