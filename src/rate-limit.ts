import type { FastifyInstance } from 'fastify';

/** Requests allowed per sender (IP address) in a window. */
export interface Limit {
  max: number;
  windowMs: number;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    rateLimit?: Limit;
  }
}

const HOUR = 3_600_000;

/** Per-sender limits on the routes that create accounts, start payments or check login answers. */
export const LIMITS = {
  signup: { max: 10, windowMs: HOUR },
  loginStart: { max: 30, windowMs: HOUR },
  loginVerify: { max: 30, windowMs: HOUR },
  esimOrder: { max: 20, windowMs: HOUR },
  // The parent page: opening a link, agreeing (which starts a payment) and withdrawing.
  parentPage: { max: 120, windowMs: HOUR },
  // Starting a bank check of age (it costs money; each account also has its own limit of tries). Generous enough
  // for many members behind one school or office connection.
  ageCheck: { max: 60, windowMs: HOUR },
} satisfies Record<string, Limit>;

/**
 * In-memory sliding window per route and sender. It holds for one server
 * process; with several instances, move it to a shared store or the proxy.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private calls = 0;

  constructor(private readonly now: () => number = Date.now) {}

  take(key: string, limit: Limit): { ok: true } | { ok: false; retryAfterSec: number } {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => x > t - limit.windowMs);
    if (recent.length >= limit.max) {
      this.hits.set(key, recent);
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((recent[0]! + limit.windowMs - t) / 1000)) };
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (++this.calls % 1000 === 0) this.sweep(t);
    return { ok: true };
  }

  private sweep(t: number) {
    const longest = Math.max(...Object.values(LIMITS).map((l) => l.windowMs));
    for (const [key, times] of this.hits) if (!times.some((x) => x > t - longest)) this.hits.delete(key);
  }
}

/** Apply `config.rateLimit` on any route that declares one. */
export function registerRateLimits(app: FastifyInstance, limiter = new RateLimiter()) {
  app.addHook('onRequest', async (req, reply) => {
    const limit = req.routeOptions.config.rateLimit;
    if (!limit) return;
    const result = limiter.take(`${req.routeOptions.url}|${req.ip}`, limit);
    if (!result.ok) {
      return reply
        .status(429)
        .header('retry-after', String(result.retryAfterSec))
        .send({ error: 'rate_limited', message: 'Too many requests from this connection. Try again later.' });
    }
  });
}
