import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../server/app.ts';
import { noLlm, testConfig } from './helpers.ts';

let app: Awaited<ReturnType<typeof createApp>>;
let base = '';
before(async () => {
  app = await createApp(testConfig(), noLlm);
  base = `http://localhost:${await app.listen(0)}`;
});
after(() => app.close());

const open = (query: string) => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${query}`);
  const msgs: any[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
  ws.on('error', () => {});
  return { ws, msgs, balls: () => msgs.filter((m) => m.type === 'ball') };
};
const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const contiguous = (balls: any[], from: number) => assert.deepEqual(balls.map((b) => b.seq), balls.map((_, i) => from + i));

test('50 sockets get every ball, in order, within a second', async () => {
  const late: number[] = [];
  const clients = Array.from({ length: 50 }, () => {
    const c = open('matchId=demo');
    c.ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'ball') late.push(Date.now() - m.ts); });
    return c;
  });
  await until(() => clients.every((c) => c.balls().length >= 10));
  for (const c of clients) { contiguous(c.balls(), c.balls()[0].seq); c.ws.close(); }
  assert.ok(Math.max(...late) < 1000, `worst ${Math.max(...late)} ms`);
});

test('a reconnecting socket gets every missed ball, in order, before live ones', async () => {
  const a = open('matchId=demo');
  await until(() => a.balls().length >= 2);
  a.ws.terminate();
  const last = a.balls().at(-1).seq;
  await until(() => app.hub.rooms.get('demo')!.state.seq >= last + 5);
  const b = open(`matchId=demo&since=${last}`);
  await until(() => b.balls().length >= 10);
  contiguous(b.balls(), last + 1);
  assert.equal(b.msgs[0].type, 'hello');
  assert.ok(b.msgs[0].replay >= 5);
  b.ws.close();
  // Joining over and over while balls are flying must never lose or repeat one.
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    await new Promise((r) => setTimeout(r, i * 13));
    const c = open('matchId=demo&since=0');
    await until(() => c.balls().length >= (c.msgs[0]?.lastSeq ?? Infinity) + 2);
    contiguous(c.balls(), 1);
    c.ws.close();
  }));
});
