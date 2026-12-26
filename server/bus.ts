import { Redis } from 'ioredis';

export interface Envelope { matchId: string; event: { type: string; [k: string]: unknown } }

/**
 * Carries events between instances. Local delivery never depends on Redis: if it is
 * down, fans on this instance still get every ball, and other instances fill the gap
 * from the database when the next ball reaches them.
 */
export interface Bus {
  publish(e: Envelope): void;
  subscribe(fn: (e: Envelope) => void): void;
  /** Sliding window; returns ms to wait, or 0 if allowed. */
  limit(key: string, max: number, windowMs: number): Promise<number>;
  close(): Promise<void>;
}

export function memoryLimiter() {
  const hits = new Map<string, number[]>();
  return (key: string, max: number, windowMs: number, now = Date.now()): number => {
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.at(-1)! < now - windowMs) hits.delete(k);
    const recent = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
    if (recent.length >= max) return recent[0]! + windowMs - now;
    recent.push(now);
    hits.set(key, recent);
    return 0;
  };
}

export function createBus(redisUrl: string | null, instance: string): Bus {
  const listeners: ((e: Envelope) => void)[] = [];
  const deliver = (e: Envelope) => listeners.forEach((fn) => fn(e));
  const local = memoryLimiter();
  if (!redisUrl) {
    return { publish: deliver, subscribe: (fn) => void listeners.push(fn), limit: async (k, m, w) => local(k, m, w), close: async () => {} };
  }

  const CHANNEL = 'krikbuzz:events';
  const pub = new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
  const sub = new Redis(redisUrl, { maxRetriesPerRequest: null });
  for (const c of [pub, sub]) c.on('error', (e: Error) => console.error('redis:', e.message));
  sub.subscribe(CHANNEL).catch((e: Error) => console.error('redis subscribe:', e.message));
  sub.on('message', (_ch: string, raw: string) => {
    const { from, e } = JSON.parse(raw) as { from: string; e: Envelope };
    if (from !== instance) deliver(e);
  });
  // One atomic step, so parallel requests on two instances cannot both take the last slot.
  const LIMIT = `
    local t = redis.call('TIME'); local now = t[1]*1000 + math.floor(t[2]/1000)
    redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - ARGV[2])
    if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then
      return math.max(1, redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')[2] + ARGV[2] - now) end
    redis.call('ZADD', KEYS[1], now, ARGV[3]); redis.call('PEXPIRE', KEYS[1], ARGV[2]); return 0`;
  return {
    publish(e) {
      deliver(e);
      pub.publish(CHANNEL, JSON.stringify({ from: instance, e })).catch((err: Error) => console.error('redis publish:', err.message));
    },
    subscribe: (fn) => void listeners.push(fn),
    async limit(key, max, windowMs) {
      try {
        return Number(await pub.eval(LIMIT, 1, `krikbuzz:limit:${key}`, max, windowMs, `${instance}:${Math.random()}`));
      } catch {
        return local(key, max, windowMs);
      }
    },
    async close() { pub.disconnect(); sub.disconnect(); },
  };
}
