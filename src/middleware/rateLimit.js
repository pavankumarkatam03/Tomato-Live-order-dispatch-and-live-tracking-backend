import { Errors } from '../utils/errors.js';

/**
 * Sliding-window counter rate limiter (Bonus feature).
 * Bucketed by route class (location / support / general) and client identity.
 */
export function createRateLimiter(config) {
  const buckets = new Map();
  const windowMs = config.rateLimitWindowMs;

  function prune() {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) buckets.delete(key);
    }
  }

  const pruneTimer = setInterval(prune, Math.max(10000, windowMs));
  pruneTimer.unref?.();

  function classify(pathname) {
    if (/^\/api\/riders\/[^/]+\/location$/.test(pathname)) {
      return { tier: 'location', max: config.rateLimitLocationMax };
    }
    if (pathname === '/api/support/ask') {
      return { tier: 'support', max: config.rateLimitSupportMax };
    }
    return { tier: 'general', max: config.rateLimitGeneralMax };
  }

  function check(req, res, pathname, actorId) {
    if (!config.rateLimitEnabled) return;
    if (pathname === '/health' || pathname === '/docs' || pathname === '/openapi.json') return;
    if (!pathname.startsWith('/api/')) return;

    const { tier, max } = classify(pathname);
    const clientIp =
      req.headers['x-forwarded-for']?.toString().split(',')[0].trim() ||
      req.socket.remoteAddress ||
      'local';
    const key = `${tier}:${actorId || clientIp}`;
    const now = Date.now();

    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    const resetSec = Math.ceil(entry.resetAt / 1000);

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetSec));

    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      throw Errors.tooManyRequests(
        `Rate limit exceeded for ${tier} endpoint. Retry after ${retryAfterSec}s.`,
        { tier, limit: max, retry_after_seconds: retryAfterSec },
      );
    }
  }

  function stop() {
    clearInterval(pruneTimer);
  }

  return { check, stop };
}
