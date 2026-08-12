import { tooMany } from './http.js';

// A fixed-window counter held in memory. Single-process by design; if this ever
// runs behind more than one node, move the counters to the database or a cache.
const buckets = new Map();

let lastSweep = 0;

function sweep(nowMs) {
  if (nowMs - lastSweep < 60_000) return;
  lastSweep = nowMs;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= nowMs) buckets.delete(key);
  }
}

export function consume(key, { max, windowMs }, nowMs = Date.now()) {
  sweep(nowMs);
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= nowMs) {
    buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
    return { ok: true, remaining: max - 1 };
  }
  bucket.count += 1;
  if (bucket.count > max) {
    return { ok: false, retryAfterMs: bucket.resetAt - nowMs };
  }
  return { ok: true, remaining: max - bucket.count };
}

export function enforce(key, limit) {
  const result = consume(key, limit);
  if (!result.ok) {
    throw tooMany(`Too many requests. Try again in ${Math.ceil(result.retryAfterMs / 1000)}s.`);
  }
}

export function reset() {
  buckets.clear();
}
