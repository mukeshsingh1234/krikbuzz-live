import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.ts';
import type { Ball } from '../shared/engine.ts';
import { noLlm, testConfig } from './helpers.ts';

// Served without starting the timers, as when a host has frozen them.
let app: Awaited<ReturnType<typeof createApp>>;
let base = '';
before(async () => {
  app = await createApp(testConfig({ serverless: true, ballMs: 200 }), noLlm);
  await new Promise<void>((r) => app.server.listen(0, r));
  base = `http://localhost:${(app.server.address() as any).port}`;
});
after(() => app.close());
const balls = async (since = 0): Promise<Ball[]> => ((await (await fetch(`${base}/api/matches/demo/balls?since=${since}`)).json()) as any).balls;

test('a request after a quiet spell finds every ball that fell due, evenly spaced', async () => {
  await balls();
  await new Promise((r) => setTimeout(r, 2100));
  const all = await balls();
  assert.ok(all.length >= 10, `${all.length} balls`);
  assert.deepEqual(all.map((b) => b.seq), all.map((_, i) => i + 1));
  for (let i = 1; i < all.length; i++) assert.ok(all[i]!.ts - all[i - 1]!.ts <= 450);
});

test('many requests at once wake the match only once', async () => {
  const { seq: last, ts } = (await balls()).at(-1)!;
  await new Promise((r) => setTimeout(r, 1000));
  const sets = await Promise.all(Array.from({ length: 20 }, () => balls(last)));
  // Two passes over the same beats would give about twice as many as fit in the time.
  const fit = Math.ceil((Date.now() - ts) / 200) + 1;
  for (const s of sets) {
    assert.ok(s.length >= 4 && s.length <= fit, `${s.length} balls, room for ${fit}`);
    assert.deepEqual(s.map((b) => b.seq), s.map((_, i) => last + 1 + i));
  }
});
