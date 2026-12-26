import { Redis } from 'ioredis';
import type { Db } from './db.ts';

export interface Envelope { matchId: string; event: { type: string; [k: string]: unknown } }

/**
 * Carries events between instances. Local delivery never depends on Redis: if it is
 * down, fans on this instance still get every ball, and other instances fill the gap
 * from the database when the next ball reaches them.
 */
export interface Bus {
  /** Resolves once other instances have been told. Local delivery has already happened. */
  publish(e: Envelope): Promise<void>;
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
    return { publish: async (e) => deliver(e), subscribe: (fn) => void listeners.push(fn), limit: async (k, m, w) => local(k, m, w), close: async () => {} };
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
    async publish(e) {
      deliver(e);
      await pub.publish(CHANNEL, JSON.stringify({ from: instance, e })).catch((err: Error) => console.error('redis publish:', err.message));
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

/**
 * The same bus over a Postgres table that every instance with fans reads four times a second.
 * LISTEN / NOTIFY would be quicker, but needs a direct connection per instance, and a
 * serverless host freezes instances without closing them until the database has none left.
 */
export function createPgBus(db: Db, instance: string, active: () => boolean, pollMs = 250): Bus {
  const listeners: ((e: Envelope) => void)[] = [];
  const deliver = (e: Envelope) => listeners.forEach((fn) => fn(e));
  let last: number | null = null;
  let seen = new Set<number>();
  let busy = 0;
  let sent = 0;
  const poll = async () => {
    // With no fans here there is nobody to tell. Joining again starts from the newest event.
    if (!active()) { last = null; return; }
    // Gives up waiting on a read that was cut off by a freeze.
    if (busy && Date.now() - busy < 2000) return;
    const mine = (busy = Date.now());
    try {
      if (last === null) {
        const old = await db.query<{ id: number }>('SELECT id::int FROM events ORDER BY id DESC LIMIT 60');
        seen = new Set(old.map((x) => x.id));
        last = old[0]?.id ?? 0;
        return;
      }
      // Ids are handed out before commit, so a slightly older one can still appear: look back a little.
      const rows = await db.query<{ id: number; origin: string; data: Envelope }>(
        'SELECT id::int, origin, data FROM events WHERE id > $1 ORDER BY id', [last - 30]);
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        if (row.origin !== instance) deliver(row.data);
      }
      last = Math.max(last, rows.at(-1)?.id ?? 0);
      if (seen.size > 500) seen = new Set(rows.map((x) => x.id));
    } catch (err) {
      console.error('events:', (err as Error).message);
    } finally {
      if (busy === mine) busy = 0;
    }
  };
  const timer = setInterval(poll, pollMs).unref();
  return {
    async publish(e) {
      deliver(e);
      try {
        await db.query('INSERT INTO events (origin, data) VALUES ($1, $2)', [instance, JSON.stringify(e)]);
        if (sent++ % 40 === 0) await db.query(`DELETE FROM events WHERE at < now() - interval '2 minutes'`);
      } catch (err) {
        console.error('events:', (err as Error).message);
      }
    },
    subscribe: (fn) => void listeners.push(fn),
    limit: (key, max, windowMs) => db.tx(async (q) => {
      await q.query(`INSERT INTO limits VALUES ($1, '{}') ON CONFLICT DO NOTHING`, [key]);
      const [row] = await q.query<{ hits: string[]; now: string }>(
        `SELECT hits, (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now FROM limits WHERE key=$1 FOR UPDATE`, [key]);
      const now = Number(row!.now);
      const recent = row!.hits.map(Number).filter((t) => t > now - windowMs);
      if (recent.length >= max) return Math.max(1, recent[0]! + windowMs - now);
      await q.query('UPDATE limits SET hits=$2::bigint[] WHERE key=$1', [key, [...recent, now]]);
      return 0;
    }),
    async close() { clearInterval(timer); },
  };
}
