import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.ts';
import { createBus } from '../server/bus.ts';
import type { Db } from '../server/db.ts';
import { loadState } from '../server/hub.ts';
import { leaderboard, predict } from '../server/predictions.ts';
import { Runner } from '../server/runner.ts';
import { pointsFor } from '../shared/engine.ts';
import type { Ball } from '../shared/engine.ts';
import { noLlm, testConfig } from './helpers.ts';

// The app is created but never started, so this file bowls every ball itself.
let app: Awaited<ReturnType<typeof createApp>>;
let db: Db;
const MATCH = { id: 'demo', teams: ['MUM', 'DEL'] as [string, string], overs: 5 };
const runner = (instance: string, leaseMs = 8000) => new Runner(db, createBus(null, instance), testConfig({ instance, leaseMs }), MATCH, () => {});
const fan = async (name: string) => {
  const id = randomUUID();
  await db.query('INSERT INTO users (id,email,name,password_hash) VALUES ($1,$2,$3,$4)', [id, `${id}@t.dev`, name, 'x']);
  return id;
};
const force = (o: string) => db.query(`UPDATE matches SET forced=$1 WHERE id='demo'`, [o]);
const code = (c: string) => (e: any) => e.code === c;

before(async () => {
  app = await createApp(testConfig(), noLlm);
  db = app.db;
});
after(() => app.close());

test('predictions lock at the first ball, refuse a second go, and score 10 / 3 / 0', async () => {
  const [a, b, c] = [await fan('A'), await fan('B'), await fan('C')] as [string, string, string];
  const r = runner('one');
  await predict(db, 'demo', a, { innings: 1, over: 1, bucket: '0-5' });
  await assert.rejects(predict(db, 'demo', a, { innings: 1, over: 1, bucket: '11+' }), code('duplicate'));
  await predict(db, 'demo', b, { innings: 1, over: 1, bucket: '6-10' });
  await predict(db, 'demo', c, { innings: 1, over: 1, bucket: '11+' });
  await force('wide');
  await r.tick();
  await assert.rejects(predict(db, 'demo', await fan('D'), { innings: 1, over: 1, bucket: '0-5' }), code('locked'), 'a wide starts the over too');
  for (let i = 0; i < 6; i++) { await force('0'); await r.tick(); }
  const board = await leaderboard(db, 'demo', 1);
  assert.deepEqual(board.map((x: any) => [x.rank, x.name, x.points]), [[1, 'A', 10], [2, 'B', 3], [3, 'C', 0]]);
  await assert.rejects(predict(db, 'demo', a, { innings: 1, over: 1, bucket: '0-5' }), code('locked'));
  for (const [body, want] of [[{ innings: 3, over: 1, bucket: '0-5' }, 'invalid_innings'], [{ innings: 1, over: 99, bucket: '0-5' }, 'invalid_over'],
    [{ innings: 1, over: 2, bucket: '7' }, 'invalid_bucket'], [undefined, 'invalid_innings']] as const) await assert.rejects(predict(db, 'demo', a, body), code(want));
  await r.stop();
});

test('parallel duplicate predictions: exactly one is kept', async () => {
  const u = await fan('Racer');
  const out = await Promise.allSettled(Array.from({ length: 8 }, () => predict(db, 'demo', u, { innings: 2, over: 3, bucket: '6-10' })));
  assert.equal(out.filter((x) => x.status === 'fulfilled').length, 1);
});

test('only the lease holder bowls, and another instance takes over without a gap', async () => {
  const a = runner('a', 300);
  const b = runner('b', 300);
  const first = (await a.tick())!;
  assert.equal(await b.tick(), null);
  await new Promise((r) => setTimeout(r, 350));
  const next = (await b.tick())!;
  assert.equal(next.seq, first.seq + 1);
  assert.equal(await a.tick(), null);
  await b.stop();
  assert.equal((await a.tick())!.seq, next.seq + 1, 'a clean stop hands over at once');
  await a.stop();
});

test('old balls are pruned only when a limit is set, and never from the live game', async () => {
  const r = new Runner(db, createBus(null, 'p'), testConfig({ instance: 'p', ballsKeep: 20 }), { ...MATCH, id: 'che-kol', teams: ['CHE', 'KOL'] }, () => {});
  await db.query(`UPDATE matches SET running=true, loops=true WHERE id='che-kol'`);
  let ends = 0;
  let last: Ball;
  do { last = (await r.tick())!; if (last.matchEnd) ends++; } while (ends < 2);
  const kept = (await db.query<{ data: Ball }>(`SELECT data FROM balls WHERE match_id='che-kol' ORDER BY seq`)).map((x) => x.data);
  assert.equal(kept[0]!.game, 2);
  assert.equal(kept[0]!.over + kept[0]!.innings, 2);
  assert.deepEqual(kept.map((b) => b.seq), kept.map((_, i) => kept[0]!.seq + i));
  assert.equal((await r.tick())!.seq, last.seq + 1);
  await r.stop();
});

test('every over of whole games is scored correctly, including ones cut short', async () => {
  const u = await fan('Steady');
  const r = runner('full');
  const start = (await loadState(db, 'demo')).game;
  for (;;) {
    const [m] = await db.query(`SELECT * FROM matches WHERE id='demo'`);
    if (m!.pos_game > start + 2) break;
    if (m!.pos_over < 5) await predict(db, 'demo', u, { innings: m!.pos_innings, over: m!.pos_over + 1, bucket: '6-10' }).catch((e) => assert.equal(e.code, 'duplicate'));
    await r.tick();
  }
  const balls = (await db.query<{ data: Ball }>(`SELECT data FROM balls WHERE match_id='demo' ORDER BY seq`)).map((x) => x.data);
  assert.deepEqual(balls.map((b) => b.seq), balls.map((_, i) => i + 1));
  const rows = await db.query(`SELECT * FROM predictions WHERE user_id=$1`, [u]);
  assert.ok(rows.length > 15);
  let scored = 0;
  for (const p of rows) {
    const over = balls.filter((b) => b.game === p.game && b.innings === p.innings && b.over === p.over);
    if (!over.length) { assert.equal(p.points, null, 'an over never bowled scores nothing'); continue; }
    if (!over.at(-1)!.overEnd) continue;
    const runs = over.reduce((s, b) => s + b.runs + b.extras, 0);
    assert.equal(p.over_runs, runs);
    assert.equal(p.points, pointsFor('6-10', runs));
    scored++;
  }
  assert.ok(scored > 15);
  await r.stop();
});
