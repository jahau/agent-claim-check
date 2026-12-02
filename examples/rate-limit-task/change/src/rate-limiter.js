export class RateLimiter {
  constructor(limit, windowMs, now = () => Date.now()) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.windowStart = now();
    this.count = 0;
  }

  take() {
    const t = this.now();
    if (t - this.windowStart > this.windowMs) {
      this.windowStart = t;
      this.count = 0;
    }
    this.count++;
  }
}
