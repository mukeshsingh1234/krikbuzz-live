import pg from 'pg';
import type { Config } from './config.ts';

export interface Query { query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]> }
export interface Db extends Query {
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** Called after the process has been frozen and resumed. Connections held elsewhere are then dead too. */
  onThaw?(fn: () => void): void;
}

/** Raise this whenever SCHEMA changes. */
const VERSION = 1;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY, email text NOT NULL UNIQUE, name text NOT NULL, password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS matches (
  id text PRIMARY KEY, title text NOT NULL, venue text NOT NULL, team_a text NOT NULL, team_b text NOT NULL,
  overs int NOT NULL, loops boolean NOT NULL DEFAULT false, running boolean NOT NULL DEFAULT false,
  last_seq int NOT NULL DEFAULT 0,
  -- The latest over that has started. Predictions are open only for overs after it.
  pos_game int NOT NULL DEFAULT 1, pos_innings int NOT NULL DEFAULT 1, pos_over int NOT NULL DEFAULT 0,
  forced text, sim_holder text, sim_expires timestamptz);
CREATE TABLE IF NOT EXISTS balls (
  match_id text NOT NULL REFERENCES matches(id), seq int NOT NULL, game int NOT NULL, innings int NOT NULL,
  over int NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (match_id, seq));
CREATE INDEX IF NOT EXISTS balls_game ON balls (match_id, game, seq);
CREATE TABLE IF NOT EXISTS predictions (
  match_id text NOT NULL REFERENCES matches(id), game int NOT NULL, innings int NOT NULL, over int NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id), bucket text NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  points int, over_runs int, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, game, innings, over, user_id));
CREATE TABLE IF NOT EXISTS chat (
  id uuid PRIMARY KEY, match_id text NOT NULL REFERENCES matches(id), user_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL, text text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS chat_recent ON chat (match_id, created_at DESC);
CREATE TABLE IF NOT EXISTS summaries (
  match_id text NOT NULL REFERENCES matches(id), game int NOT NULL, innings int NOT NULL, data jsonb NOT NULL,
  PRIMARY KEY (match_id, game, innings));
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), match_id text NOT NULL REFERENCES matches(id), sub jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS limits (key text PRIMARY KEY, hits bigint[] NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value jsonb NOT NULL);
-- Hosts such as Supabase also serve tables over a public API. With row security on and no
-- policies, that API sees nothing; this app connects as the owner and is not affected.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE balls ENABLE ROW LEVEL SECURITY;
ALTER TABLE predictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat ENABLE ROW LEVEL SECURITY;
ALTER TABLE summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_subs ENABLE ROW LEVEL SECURITY;
ALTER TABLE limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
`;

/** Postgres when DATABASE_URL is set, otherwise an embedded Postgres (PGlite) so the app runs with no setup. */
export async function openDb(cfg: Pick<Config, 'databaseUrl' | 'dataDir' | 'serverless'>): Promise<Db> {
  if (!cfg.databaseUrl) {
    const { PGlite } = await import('@electric-sql/pglite');
    const lite = cfg.dataDir ? new PGlite(cfg.dataDir) : new PGlite();
    await lite.exec(SCHEMA);
    return {
      query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
      tx: (fn) => lite.transaction((t) => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any })) as any,
      close: () => lite.close(),
    };
  }
  // pg already verifies certificates for these modes; naming it keeps that when its default changes.
  const url = cfg.databaseUrl.replace(/sslmode=(require|prefer|verify-ca)\b/, 'sslmode=verify-full');
  const open = () => {
    const p = new pg.Pool({
      connectionString: url, query_timeout: 5000, max: cfg.serverless ? 4 : 10, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 5000, keepAlive: true,
    });
    p.on('error', (e) => console.error('postgres idle client:', e.message));
    return p;
  };
  let pool = open();
  const thawed: (() => void)[] = [];
  // Connections die silently while a serverless host has the process frozen, and a query on
  // one hangs. A heartbeat that is late means we were frozen: start again with new ones.
  let beat = Date.now();
  const checkFreeze = () => {
    const slept = Date.now() - beat;
    beat = Date.now();
    if (slept < 4000) return;
    const old = pool;
    pool = open();
    old.end().catch(() => {});
    thawed.forEach((fn) => fn());
  };
  const heart = cfg.serverless ? setInterval(checkFreeze, 1000).unref() : undefined;
  const fresh = () => { if (heart) checkFreeze(); return pool; };
  // Two instances may boot together; the lock stops them racing on CREATE TABLE.
  const boot = await pool.connect();
  try {
    await boot.query('BEGIN');
    await boot.query('SELECT pg_advisory_xact_lock(727001)');
    // ALTER TABLE waits for, and blocks, running queries, so a routine start must skip it.
    const { rows } = await boot.query(`SELECT to_regclass('settings') IS NOT NULL AS there`);
    const done = rows[0].there && (await boot.query(`SELECT 1 FROM settings WHERE key='schema' AND value=$1::jsonb`, [VERSION])).rowCount;
    if (!done) {
      await boot.query(SCHEMA);
      await boot.query(`INSERT INTO settings VALUES ('schema', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value=$1::jsonb`, [VERSION]);
    }
    await boot.query('COMMIT');
  } catch (e) {
    await boot.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    boot.release();
  }
  return {
    onThaw: (fn) => void thawed.push(fn),
    query: async (sql, params) => (await fresh().query(sql, params)).rows as any,
    async tx(fn) {
      const c = await fresh().connect();
      let broken: Error | undefined;
      try {
        await c.query('BEGIN');
        // A host may freeze this process half-way through. Postgres must then drop the
        // transaction itself, or its lock on the match row would stop the feed for everyone.
        await c.query(`SET LOCAL idle_in_transaction_session_timeout = 1500; SET LOCAL lock_timeout = 3000`);
        const out = await fn({ query: async (sql, params) => (await c.query(sql, params)).rows as any });
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch((err: Error) => { broken = err; });
        throw e;
      } finally {
        c.release(broken);
      }
    },
    close: () => { clearInterval(heart); return pool.end(); },
  };
}
