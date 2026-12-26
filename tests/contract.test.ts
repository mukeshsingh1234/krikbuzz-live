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

const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
};
let n = 0;
const signup = async () => {
  const email = `fan${++n}@test.dev`;
  const { body } = await call('POST', '/api/auth/signup', { email, password: 'secret1', name: `Fan ${n}` });
  return { email, token: body.token as string, id: body.user.id as string };
};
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

test('health', async () => assert.deepEqual((await call('GET', '/api/health')).body, { status: 'ok' }));

test('sign up, log in, and roles', async () => {
  const s = await call('POST', '/api/auth/signup', { email: 'Role@Test.dev', password: 'secret1', name: 'Role', role: 'admin' });
  assert.equal(s.status, 201);
  assert.equal(s.body.user.role, 'fan', 'a role in the body is ignored');
  assert.equal(s.body.user.password_hash, undefined);
  assert.equal((await call('POST', '/api/auth/signup', { email: 'role@test.dev', password: 'secret1', name: 'x' })).status, 409);
  assert.equal((await call('POST', '/api/auth/signup', { email: 'nope', password: 'secret1', name: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/auth/signup', { email: 'a@b.co', password: '123', name: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/auth/signup')).status, 400);
  assert.equal((await call('POST', '/api/auth/login', { email: 'role@test.dev', password: 'wrong' })).status, 401);
  const l = await call('POST', '/api/auth/login', { email: 'role@test.dev', password: 'secret1' });
  assert.ok(l.body.token);
  assert.equal((await call('POST', '/api/matches/demo/simulate', {})).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/simulate', {}, 'junk')).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/simulate', {}, l.body.token)).status, 403);
  const admin = await call('POST', '/api/auth/login', { email: 'admin@test.dev', password: 'admin-pass' });
  assert.equal(admin.body.user.role, 'admin');
  assert.equal((await call('POST', '/api/matches/demo/simulate', {}, admin.body.token)).status, 200);
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'stop' }, admin.body.token)).status, 409);
  const other = await call('POST', '/api/matches/che-kol/simulate', undefined, admin.body.token);
  assert.equal(other.body.match.status, 'live');
});

test('password guessing is stopped', async () => {
  const { email } = await signup();
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await call('POST', '/api/auth/login', { email, password: `bad${i}` })).status);
  assert.deepEqual([codes[9], codes[10]], [401, 429]);
});

test('matches and ball replay over HTTP', async () => {
  assert.ok((await call('GET', '/api/matches')).body.matches.some((m: any) => m.id === 'demo' && m.status === 'live'));
  await until(() => app.hub.rooms.get('demo')!.state.seq > 8);
  const all = (await call('GET', '/api/matches/demo/balls?since=0')).body.balls;
  contiguous(all, 1);
  contiguous((await call('GET', '/api/matches/demo/balls?since=5')).body.balls, 6);
  const page = (await call('GET', '/api/matches/demo/balls?since=2&limit=3')).body;
  contiguous(page.balls, 3);
  assert.equal(page.balls.length, 3);
  assert.deepEqual((await call('GET', '/api/matches/demo/balls?since=999999')).body.balls, []);
  assert.equal((await call('GET', '/api/matches/demo/balls?since=x')).status, 400);
  assert.equal((await call('GET', '/api/matches/none/balls')).status, 404);
});

test('bad sockets are refused', async () => {
  for (const [query, status] of [['matchId=none', 404], ['matchId=demo&since=abc', 400], ['matchId=demo&since=-1', 400]] as const) {
    const { ws } = open(query);
    const got = await new Promise((r) => ws.on('unexpected-response', (_req, res) => { r(res.statusCode); ws.terminate(); }));
    assert.equal(got, status);
  }
});

test('predictions over HTTP and on the leaderboard', async () => {
  const { token, id } = await signup();
  const body = { innings: 2, over: 5, bucket: '6-10' };
  assert.equal((await call('POST', '/api/matches/demo/predictions', body)).status, 401);
  // The match can move on between any two calls at this speed, so aim at whichever game accepts it.
  let made = await call('POST', '/api/matches/demo/predictions', body, token);
  if (made.status === 409) { await new Promise((r) => setTimeout(r, 1500)); made = await call('POST', '/api/matches/demo/predictions', body, token); }
  assert.equal(made.status, 201);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { ...body, bucket: '5' }, token)).status, 400);
  assert.equal((await call('POST', '/api/matches/none/predictions', body, token)).status, 404);
  assert.ok((await call('GET', '/api/matches/demo/leaderboard')).body.leaderboard.some((r: any) => r.userId === id));
  assert.equal((await call('GET', '/api/matches/demo/predictions', undefined, token)).body.predictions.length, 1);
});

test('chat: realtime, moderation and rate limit', async () => {
  const { token } = await signup();
  const c = open('matchId=demo');
  await until(() => c.msgs.length > 0);
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: 'hi' })).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: '  ' }, token)).status, 400);
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: 'What a match!' }, token)).status, 201);
  await until(() => c.msgs.some((m) => m.type === 'chat' && m.message.text === 'What a match!'));
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: 'you are a fucking idiot' }, token)).status, 422);
  const rest = await Promise.all(Array.from({ length: 6 }, (_, i) => call('POST', '/api/matches/demo/chat', { text: `go ${i}` }, token)));
  assert.deepEqual(rest.map((r) => r.status).sort(), [201, 201, 201, 429, 429, 429]);
  assert.ok(Number(rest.find((r) => r.status === 429)!.headers.get('retry-after')) > 0);
  const { messages } = (await call('GET', '/api/matches/demo/chat')).body;
  assert.ok(messages.length === 4 && !messages.some((m: any) => /idiot/.test(m.text)));
  c.ws.close();
});

test('ask', async () => {
  const good = await call('POST', '/api/matches/demo/ask', { question: 'what is the score?' });
  assert.equal(good.status, 200);
  assert.match(good.body.answer, /\d+\/\d+/);
  assert.match((await call('POST', '/api/matches/demo/ask', { question: 'Who will win the world cup?' })).body.answer, /can't answer/);
  assert.equal((await call('POST', '/api/matches/demo/ask', {})).status, 400);
});

test('push subscriptions only accept real push services', async () => {
  const { token } = await signup();
  const keys = { p256dh: 'x', auth: 'y' };
  const add = (endpoint: string) => call('POST', '/api/matches/demo/push', { subscription: { endpoint, keys } }, token);
  assert.equal((await add('http://169.254.169.254/latest')).status, 400);
  assert.equal((await add('https://evil.dev/fcm.googleapis.com')).status, 400);
  assert.equal((await add('https://updates.push.services.mozilla.com/wpush/v2/abc')).status, 201);
});

test('errors are JSON', async () => {
  assert.equal((await call('GET', '/api/nope')).body.code, 'not_found');
  const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
  assert.equal(res.status, 400);
});
