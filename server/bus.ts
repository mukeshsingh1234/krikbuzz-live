import { Redis } from 'ioredis';
import pg from 'pg';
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

/** The same bus over Postgres LISTEN / NOTIFY, for hosts where adding Redis is not worth it. */
export function createPgBus(db: Db, listenUrl: string, instance: string): Bus {
  const listeners: ((e: Envelope) => void)[] = [];
  const deliver = (e: Envelope) => listeners.forEach((fn) => fn(e));
  let client: pg.Client | null = null;
  let closed = false;
  let restart = () => {};
  db.onThaw?.(() => restart());
  const listen = async () => {
    if (closed) return;
    const c = new pg.Client({ connectionString: listenUrl.replace(/sslmode=(require|prefer|verify-ca)\b/, 'sslmode=verify-full'), connectionTimeoutMillis: 5000, query_timeout: 5000, keepAlive: true });
    let gone = false;
    const again = () => {
      if (gone) return;
      gone = true;
      c.end().catch(() => {});
      if (!closed) setTimeout(listen, 200).unref();
    };
    restart = again;
    c.on('error', again);
    c.on('end', again);
    c.on('notification', (n) => {
      const { from, e } = JSON.parse(n.payload!) as { from: string; e: Envelope };
      if (from !== instance) deliver(e);
    });
    try {
      await c.connect();
      await c.query('LISTEN krikbuzz');
      client = c;
    } catch (err) {
      console.error('listen:', (err as Error).message);
      again();
    }
  };
  void listen();
  return {
    async publish(e) {
      deliver(e);
      const payload = JSON.stringify({ from: instance, e });
      // Postgres refuses more than 8000 bytes. Balls are far smaller; an oversized extra is skipped.
      if (Buffer.byteLength(payload) > 7900) return;
      await db.query(`SELECT pg_notify('krikbuzz', $1)`, [payload]).catch((err: Error) => console.error('notify:', err.message));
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
    async close() { closed = true; await client?.end().catch(() => {}); },
  };
}
