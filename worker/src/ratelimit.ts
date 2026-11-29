/** In-memory sliding-window limiter (per isolate / Durable Object). Good enough to stop paste spam. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 1000) for (const [k, v] of this.hits) if (v.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
    return true;
  }

  /** Forget everyone (tests). */
  clear(): void {
    this.hits.clear();
  }
}

/** Codes per user per minute (Compendium 01 Section 3.4: rate limit before work). */
export const codeLimiter = new RateLimiter(5, 60_000);
/** Fresh Bounty Pack posts (/bl pack) per server per minute. Over the limit, the pack is updated in place. */
export const packLimiter = new RateLimiter(1, 60_000);
/** "Add … to the guild blacklist?" prompts per user per minute (spec 5.13). Over the limit, no prompt. */
export const promptLimiter = new RateLimiter(5, 60_000);
/** Screenshots scanned for a QR code per user per minute. Over the limit, images are simply not scanned. */
export const imageLimiter = new RateLimiter(6, 60_000);
