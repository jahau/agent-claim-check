# weather-client

A tiny client for the Example Weather API.

```js
const client = new WeatherClient({ fetch });
const { temperature } = await client.current("Tampere");
```
