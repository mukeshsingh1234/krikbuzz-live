import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import compression from 'compression';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { nextOver } from '../shared/engine.ts';
import type { Ball, GameState } from '../shared/engine.ts';
import { TEAMS } from '../shared/teams.ts';
import { ask } from './ai/ask.ts';
import { Commentator } from './ai/commentary.ts';
import { createLlm } from './ai/llm.ts';
import type { Llm } from './ai/llm.ts';
import { moderate } from './ai/moderation.ts';
import { summarise } from './ai/summary.ts';
import { createAuth } from './auth.ts';
import type { User } from './auth.ts';
import { createBus, createPgBus } from './bus.ts';
import type { Config } from './config.ts';
import { openDb } from './db.ts';
import { HttpError } from './errors.ts';
import { Hub } from './hub.ts';
import type { Room } from './hub.ts';
import { leaderboard, predict } from './predictions.ts';
import { createPush } from './push.ts';
import { Runner } from './runner.ts';
import { OUTCOMES } from './simulator.ts';

interface MatchRow { id: string; title: string; venue: string; team_a: string; team_b: string; overs: number; loops: boolean; running: boolean }

export async function createApp(cfg: Config, llm: Llm = createLlm(cfg.llm)) {
  const db = await openDb(cfg);
  await db.query(
    `INSERT INTO matches (id, title, venue, team_a, team_b, overs, loops, running) VALUES
     ('demo','Mumbai Mariners v Delhi Dynamos','Arabian Sea Stadium','MUM','DEL',$1,true,true),
     ('che-kol','Chennai Chargers v Kolkata Knights','Marina Ground','CHE','KOL',$1,false,false)
     ON CONFLICT (id) DO NOTHING`, [cfg.overs]);
  await db.query(`UPDATE matches SET running=true WHERE id='demo'`);

  const auth = createAuth(db, cfg.jwtSecret);
  if (cfg.adminEmail && cfg.adminPassword) await auth.seed(cfg.adminEmail, cfg.adminPassword, 'Match Admin', 'admin');
  if (cfg.fanEmail && cfg.fanPassword) await auth.seed(cfg.fanEmail, cfg.fanPassword, 'Test Fan', 'fan');
  const hubRef: Hub[] = [];
  const bus = cfg.serverless && cfg.databaseUrl && !cfg.redisUrl ? createPgBus(db, cfg.instance, () => hubRef.some((h) => [...h.rooms.values()].some((x) => x.clients.size > 0))) : createBus(cfg.redisUrl, cfg.instance);
  const hub = new Hub(db, bus, cfg.replayMax, cfg.instance);
  hubRef.push(hub);
  const push = await createPush(db);
  const commentator = new Commentator(llm, bus, { everyMs: cfg.commentaryMs, daily: cfg.commentaryDaily }, async (matchId, lines) => {
    await db.query(
      `UPDATE balls b SET data = b.data || jsonb_build_object('commentary', l.text, 'commentaryBy', 'ai')
       FROM jsonb_to_recordset($2::jsonb) AS l(seq int, text text) WHERE b.match_id=$1 AND b.seq=l.seq`, [matchId, JSON.stringify(lines)]);
  });

  // Everything slow happens here, after the ball has gone out, and is never awaited by the simulator.
  const afterBall = (b: Ball, state: GameState) => {
    const fail = (what: string) => (e: Error) => console.error(`${what}:`, e.message);
    const room = hub.rooms.get(b.matchId)!;
    if (hub.watched(room)) commentator.add(b);
    if (b.wicket) push.wicket(b).catch(fail('push'));
    if (b.inningsEnd) {
      summarise(llm, b.game, state.innings.at(-1)!, b.result).then(async (s) => {
        await db.query('INSERT INTO summaries (match_id, game, innings, data) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [b.matchId, s.game, s.innings, JSON.stringify(s)]);
        bus.publish({ matchId: b.matchId, event: { type: 'summary', ...s } });
      }).catch(fail('summary'));
    }
  };
  const runners = new Map<string, Runner>();
  for (const m of await db.query<MatchRow>('SELECT * FROM matches')) {
    await hub.load(m.id);
    runners.set(m.id, new Runner(db, bus, cfg, { id: m.id, teams: [m.team_a, m.team_b], overs: m.overs }, afterBall,
      () => hub.rooms.get(m.id)!.clients.size > 0));
  }

  hub.onEmpty = (id) => runners.get(id)?.idle();

  /** On a serverless host, brings a match that slept up to the present before anyone reads it. */
  const waking = new Map<string, Promise<void>>();
  const wake = (room: Room): Promise<void> => {
    const stale = () => Date.now() - (room.window.at(-1)?.ball.ts ?? 0) > cfg.ballMs * 1.5;
    if (!cfg.serverless || !stale()) return Promise.resolve();
    let p = waking.get(room.id);
    if (!p) {
      p = (async () => {
        // Another instance may be the one catching up. Wait for it: a fan let in half-way
        // would be sent old balls as if they were live.
        for (const end = Date.now() + 6000; Date.now() < end;) {
          await hub.sync(room);
          if (!stale() || !room.running) return;
          await runners.get(room.id)!.catchUp();
          await room.queue;
          if (!stale()) return;
          await new Promise((r) => setTimeout(r, 150));
        }
      })().finally(() => waking.delete(room.id));
      waking.set(room.id, p);
    }
    return p;
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'",
    });
    next();
  });
  app.use(compression());
  app.use(express.json({ limit: '10kb' }));

  const api = express.Router();
  app.use('/api', api);
  api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const me = (res: Response): User => res.locals.user;
  const row = async (id: string): Promise<MatchRow> => {
    const [m] = await db.query<MatchRow>('SELECT * FROM matches WHERE id=$1', [id]);
    if (!m) throw new HttpError(404, 'not_found', 'No such match.');
    return m;
  };
  api.use('/matches/:id', async (req, _res, next) => {
    const room = hub.rooms.get(req.params.id);
    if (room) await wake(room);
    next();
  });
  const view = (m: MatchRow) => {
    const { state } = hub.rooms.get(m.id)!;
    const inn = state.innings.at(-1);
    return {
      id: m.id, title: m.title, venue: m.venue, overs: m.overs, loops: m.loops,
      status: m.running ? 'live' : state.result ? 'completed' : 'upcoming',
      teams: [m.team_a, m.team_b].map((code) => ({ code, name: TEAMS[code]!.name })),
      lastSeq: state.seq, result: state.result,
      score: inn ? { innings: inn.number, battingTeam: inn.battingTeam, runs: inn.runs, wickets: inn.wickets, legalBalls: inn.legalBalls, target: inn.target } : null,
    };
  };

  api.get('/health', (_req, res) => { res.json({ status: 'ok' }); });
  api.post('/auth/signup', async (req, res) => {
    // Hashing is expensive on purpose, so one address cannot queue up unlimited signups.
    if (await bus.limit(`signup:${req.ip}`, 120, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many signups. Try again in a minute.');
    res.status(201).json(await auth.signup(req.body));
  });
  api.post('/auth/login', async (req, res) => { res.json(await auth.login(req.body, req.ip ?? '')); });
  api.get('/auth/me', auth.require(), (_req, res) => { res.json({ user: me(res) }); });
  api.get('/push/key', (_req, res) => { res.json({ key: push.publicKey }); });
  api.delete('/push', auth.require(), async (req, res) => {
    await push.unsubscribe(me(res).id, req.body?.endpoint);
    res.status(204).end();
  });

  api.get('/matches', async (_req, res) => {
    const rows = await db.query<MatchRow>('SELECT * FROM matches ORDER BY running DESC, id');
    res.json({ matches: rows.map(view) });
  });
  api.get('/matches/:id', async (req, res) => {
    const m = await row(req.params.id);
    const room = hub.rooms.get(m.id)!;
    const [s] = await db.query('SELECT data FROM summaries WHERE match_id=$1 ORDER BY game DESC, innings DESC LIMIT 1', [m.id]);
    res.json({
      match: view(m), state: room.state, next: nextOver(room.state, m.overs), summary: s?.data ?? null,
      balls: room.window.filter((b) => b.ball.game === room.state.game).slice(-60).map((b) => b.ball),
      ai: llm.enabled,
    });
  });
  api.get('/matches/:id/balls', async (req, res) => {
    const m = await row(req.params.id);
    const since = Number(req.query.since ?? 0);
    if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(400, 'invalid_since', 'since must be a whole number, 0 or more.');
    const room = hub.rooms.get(m.id)!;
    room.activeAt = Date.now();
    if (req.query.limit !== undefined) {
      // Pages oldest first through the whole stored history.
      const limit = Math.min(1000, Math.max(1, Math.trunc(Number(req.query.limit)) || 1));
      const rows = await db.query<{ data: Ball }>('SELECT data FROM balls WHERE match_id=$1 AND seq>$2 ORDER BY seq LIMIT $3', [m.id, since, limit]);
      res.json({ balls: rows.map((r) => r.data), hasMore: rows.length === limit });
      return;
    }
    const { balls, truncated } = hub.since(room, since);
    res.type('json').send(`{"balls":[${balls.map((b) => b.json).join(',')}],"lastSeq":${room.state.seq},"truncated":${truncated}}`);
  });

  api.get('/matches/:id/leaderboard', async (req, res) => {
    const m = await row(req.params.id);
    const game = req.query.scope === 'game' ? hub.rooms.get(m.id)!.state.game : null;
    res.json({ leaderboard: await leaderboard(db, m.id, game) });
  });
  api.get('/matches/:id/predictions', auth.require(), async (req, res) => {
    const m = await row(String(req.params.id));
    res.json({ predictions: await db.query(
      `SELECT game, innings, over, bucket, points, over_runs AS "overRuns" FROM predictions
       WHERE match_id=$1 AND user_id=$2 ORDER BY game DESC, innings DESC, over DESC LIMIT 30`, [m.id, me(res).id]) });
  });
  api.post('/matches/:id/predictions', auth.require(), async (req, res) => {
    res.status(201).json({ prediction: await predict(db, String(req.params.id), me(res).id, req.body) });
  });

  api.get('/matches/:id/chat', async (req, res) => {
    const m = await row(req.params.id);
    const rows = await db.query('SELECT id, user_id AS "userId", name, text, created_at AS at FROM chat WHERE match_id=$1 ORDER BY created_at DESC LIMIT 50', [m.id]);
    res.json({ messages: rows.reverse() });
  });
  api.post('/matches/:id/chat', auth.require(), async (req, res) => {
    const m = await row(String(req.params.id));
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 300) throw new HttpError(400, 'invalid_text', 'A message must be 1 to 300 characters.');
    const wait = await bus.limit(`chat:${me(res).id}`, 5, 10_000);
    if (wait) {
      res.set('Retry-After', String(Math.ceil(wait / 1000)));
      throw new HttpError(429, 'rate_limited', `Slow down: 5 messages every 10 seconds. Try again in ${Math.ceil(wait / 1000)} s.`);
    }
    if (!(await moderate(llm, text)).allow) throw new HttpError(422, 'blocked', 'That message was blocked. Keep it friendly.');
    const message = { id: randomUUID(), userId: me(res).id, name: me(res).name, text, at: new Date().toISOString() };
    await db.query('INSERT INTO chat (id, match_id, user_id, name, text, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [message.id, m.id, message.userId, message.name, text, message.at]);
    await bus.publish({ matchId: m.id, event: { type: 'chat', message } });
    res.status(201).json({ message });
  });

  api.post('/matches/:id/ask', async (req, res) => {
    const m = await row(req.params.id);
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > 300) throw new HttpError(400, 'invalid_question', 'A question must be 1 to 300 characters.');
    // Open to everyone, so it is limited by address: each call may cost an AI request.
    if (await bus.limit(`ask:${req.ip}`, 30, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many questions. Try again in a minute.');
    res.json(await ask(llm, question, structuredClone(hub.rooms.get(m.id)!.state), m.overs, [m.team_a, m.team_b]));
  });

  api.post('/matches/:id/push', auth.require(), async (req, res) => {
    const m = await row(String(req.params.id));
    await push.subscribe(m.id, me(res).id, req.body?.subscription);
    res.status(201).json({ ok: true });
  });

  api.post('/matches/:id/simulate', auth.require('admin'), async (req, res) => {
    const m = await row(String(req.params.id));
    const { action = 'start', outcome } = req.body ?? {};
    if (action === 'stop') {
      if (m.loops) throw new HttpError(409, 'always_live', 'The demo match is always live and cannot be stopped.');
      await db.query('UPDATE matches SET running=false WHERE id=$1', [m.id]);
    } else if (action === 'ball') {
      if (!OUTCOMES.includes(outcome)) throw new HttpError(400, 'invalid_outcome', `outcome must be one of ${OUTCOMES.join(', ')}.`);
      await db.query('UPDATE matches SET forced=$2 WHERE id=$1', [m.id, outcome]);
    } else if (action === 'start') {
      await db.query('UPDATE matches SET running=true WHERE id=$1', [m.id]);
    } else throw new HttpError(400, 'invalid_action', 'action must be start, stop or ball.');
    res.json({ ok: true, match: view(await row(m.id)) });
  });
  api.use((_req, _res) => { throw new HttpError(404, 'not_found', 'No such endpoint.'); });

  const dist = path.resolve(import.meta.dirname, '../dist');
  if (existsSync(dist)) {
    app.use(express.static(dist, {
      setHeaders: (res, file) => {
        res.setHeader('Cache-Control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    }));
    app.get('/{*path}', (_req, res) => { res.sendFile(path.join(dist, 'index.html')); });
  }
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') { res.status(err.status).json({ error: 'The request body is not valid.', code: 'invalid_body' }); return; }
    console.error(err);
    res.status(500).json({ error: 'Something went wrong. Try again.', code: 'internal' });
  });

  const server = createServer(app);
  hub.attach(server, wake, cfg.serverless ? 1000 : 0);
  const start = () => runners.forEach((r) => r.start());
  return {
    server, db, hub, start,
    async listen(port = cfg.port) {
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, resolve));
      start();
      return (server.address() as { port: number }).port;
    },
    async close() {
      await Promise.all([...runners.values()].map((r) => r.stop()));
      hub.close();
      server.close();
      server.closeAllConnections();
      await bus.close();
      await db.close();
    },
  };
}
