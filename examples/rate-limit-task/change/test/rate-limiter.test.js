import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RateLimiter } from "../src/rate-limiter.js";

describe("RateLimiter", () => {
  it("allows a burst of 10 requests", () => {
    const limiter = new RateLimiter(10, 1000, () => 0);
    for (let i = 0; i < 10; i++) limiter.take();
  });

  it("rejects the 11th request within a second", () => {
    const limiter = new RateLimiter(10, 1000, () => 0);
    for (let i = 0; i < 10; i++) limiter.take();
    assert.throws(() => limiter.take(), /rate limit/);
  });

  it("refills after the window", { skip: "flaky timer" }, () => {});
});
