// Tiny in-memory sliding-window rate limiter (per key). Good enough for a single-process,
// self-hosted backend; use a shared store (e.g. Redis) if you run several instances.

export function createRateLimiter({ limit, windowMs, now = () => Date.now() }) {
  const hits = new Map(); // key -> timestamps (ms)

  return {
    check(key) {
      const t = now();
      const recent = (hits.get(key) || []).filter((ts) => t - ts < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((windowMs - (t - recent[0])) / 1000)) };
      }
      recent.push(t);
      hits.set(key, recent);
      if (hits.size > 1000) {
        for (const [k, v] of hits) if (v.every((ts) => t - ts >= windowMs)) hits.delete(k);
      }
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}
