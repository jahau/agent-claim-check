import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WeatherClient } from "../src/client.js";

describe("WeatherClient", () => {
  it("returns the current temperature", async () => {
    const fetch = async () => ({ ok: true, json: async () => ({ temperature: -3 }) });
    const client = new WeatherClient({ fetch });
    assert.deepEqual(await client.current("Tampere"), { temperature: -3 });
  });
});
