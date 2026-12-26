import { randomBytes, randomUUID } from 'node:crypto';

export interface Config {
  port: number;
  databaseUrl: string | null;
  /** A connection that supports LISTEN, when databaseUrl is a transaction pooler. */
  listenUrl?: string | null;
  /** The process only runs while a request or socket is open, and has unknown siblings. */
  serverless?: boolean;
  dataDir: string | null;
  redisUrl: string | null;
  jwtSecret: string;
  adminEmail: string | null;
  adminPassword: string | null;
  fanEmail?: string | null;
  fanPassword?: string | null;
  ballMs: number;
  overs: number;
  replayMax: number;
  /** Newest balls to keep per looping match; 0 keeps every ball. */
  ballsKeep: number;
  keepAwakeUrl?: string | null;
  leaseMs: number;
  commentaryMs: number;
  commentaryDaily: number;
  llm: { name: string; baseUrl: string; key: string; model: string }[];
  instance: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  if (production && !env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
  if (production && !env.DATABASE_URL) throw new Error('DATABASE_URL is required in production');
  const llm: Config['llm'] = [];
  const add = (name: string, key: string | undefined, baseUrl: string, model: string) => {
    if (key) llm.push({ name, key, baseUrl: baseUrl.replace(/\/$/, ''), model });
  };
  // All of these speak the OpenAI chat-completions shape. They are tried in this order.
  add('groq', env.GROQ_API_KEY, 'https://api.groq.com/openai/v1', env.GROQ_MODEL || 'openai/gpt-oss-20b');
  add('gemini', env.GEMINI_API_KEY, 'https://generativelanguage.googleapis.com/v1beta/openai', env.GEMINI_MODEL || 'gemini-3.1-flash-lite');
  if (env.LLM_BASE_URL && env.LLM_MODEL) add('custom', env.LLM_API_KEY || 'none', env.LLM_BASE_URL, env.LLM_MODEL);
  return {
    port: Number(env.PORT || 4000),
    databaseUrl: env.DATABASE_URL || null,
    listenUrl: env.DATABASE_URL_UNPOOLED || env.DATABASE_URL || null,
    serverless: !!env.VERCEL || env.SERVERLESS === '1',
    dataDir: env.DATA_DIR || './data',
    redisUrl: env.REDIS_URL || null,
    // Without a secret in development, sessions simply end when the server restarts.
    jwtSecret: env.JWT_SECRET || randomBytes(32).toString('hex'),
    adminEmail: env.ADMIN_EMAIL || null,
    adminPassword: env.ADMIN_PASSWORD || null,
    fanEmail: env.FAN_EMAIL || null,
    fanPassword: env.FAN_PASSWORD || null,
    // The brief needs a ball at least every 3 s; the cap leaves room for a slow database.
    ballMs: Math.min(2800, Number(env.BALL_MS || 2500)),
    overs: Number(env.MATCH_OVERS || 20),
    replayMax: Number(env.REPLAY_MAX || 3000),
    ballsKeep: env.BALLS_KEEP ? Math.max(5000, Number(env.BALLS_KEEP)) : 0,
    keepAwakeUrl: env.KEEP_AWAKE === '1' ? env.RENDER_EXTERNAL_URL || null : null,
    leaseMs: 5000,
    commentaryMs: Number(env.COMMENTARY_MS || 15000),
    commentaryDaily: Number(env.COMMENTARY_DAILY || 800),
    llm,
    instance: randomUUID(),
  };
}
