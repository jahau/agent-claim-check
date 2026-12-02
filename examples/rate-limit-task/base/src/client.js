export class WeatherClient {
  constructor({ fetch, baseUrl = "https://weather.example.invalid/v1" }) {
    this.fetch = fetch;
    this.baseUrl = baseUrl;
  }

  async current(city) {
    const response = await this.fetch(`${this.baseUrl}/current?city=${encodeURIComponent(city)}`);
    if (!response.ok) throw new Error(`weather API returned ${response.status}`);
    return response.json();
  }
}
