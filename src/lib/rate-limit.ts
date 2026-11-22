import "server-only";

/**
 * Sliding-window limiter kept in this server instance's memory. It stops a client hammering an
 * endpoint (a stuck key, a script); it is not a hard global quota, since each instance counts on
 * its own. Use for cheap read endpoints, not for anything security-critical.
 */
export function rateLimiter({ limit, windowMs }: { limit: number; windowMs: number }) {
  const hits = new Map<string, number[]>();
  return function allow(key: string, now = Date.now()) {
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5000) {
      for (const [k, ts] of hits) if (!ts.some((t) => now - t < windowMs)) hits.delete(k);
    }
    return true;
  };
}
