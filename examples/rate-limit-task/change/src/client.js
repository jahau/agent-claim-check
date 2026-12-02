import { RateLimiter } from "./rate-limiter.js";

export class WeatherClient {
  constructor({ fetch, baseUrl = "https://weather.example.invalid/v1", limiter = new RateLimiter(10, 1000) }) {
    this.fetch = fetch;
    this.baseUrl = baseUrl;
    this.limiter = limiter;
  }

  async current(city) {
    this.limiter.take();
    const response = await this.fetch(`${this.baseUrl}/current?city=${encodeURIComponent(city)}`);
    if (!response.ok) throw new Error(`weather API returned ${response.status}`);
    return response.json();
  }
}
