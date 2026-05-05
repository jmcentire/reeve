// Memory weather adapter. Tests inject fixed forecasts per (lat,
// lng, date) so weather-dependent assertions are deterministic.

import type { WeatherAdapter, WeatherForecast } from './interface.js';

export class MemoryWeatherAdapter implements WeatherAdapter {
  readonly #data = new Map<string, WeatherForecast>();

  __set(args: {
    latitude: number;
    longitude: number;
    forecast: WeatherForecast;
  }): void {
    this.#data.set(this.#key(args.latitude, args.longitude, args.forecast.date), args.forecast);
  }

  __reset(): void {
    this.#data.clear();
  }

  async forecastForDate(args: {
    latitude: number;
    longitude: number;
    date: string;
  }): Promise<WeatherForecast | null> {
    return this.#data.get(this.#key(args.latitude, args.longitude, args.date)) ?? null;
  }

  #key(lat: number, lng: number, date: string): string {
    return `${lat.toFixed(4)},${lng.toFixed(4)}:${date}`;
  }
}
